import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeGateway } from '../websocket/realtime.gateway';
import { PushService } from '../push/push.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import {
  MARCA_CONFERENCIA_MATRIZ,
  ORIGEM_CONFERENCIA_MATRIZ,
  conferenciaMatrizLigada,
  conferenciaMatrizSeguraCard,
  exigeConferenciaMatriz,
  reaisDaConferencia,
  situacaoConferenciaMatriz,
  tetoConferenciaMatriz,
} from '../common/conferencia-matriz';

/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  CONFERÊNCIA DA MATRIZ (ordem do dono, 29/12/2026) — as três coisas que a
 *  régua de `common/conferencia-matriz.ts` precisa de alguém pra fazer:
 *
 *   1. AVISAR a matriz quando um pedido do site acima do teto é PAGO
 *      (`aoPagar`): nota no histórico, toast + som na retaguarda (socket
 *      `conferencia-matriz:pendente`), push no celular de quem é admin/operator
 *      e WhatsApp pros números de `CONFERENCIA_MATRIZ_WHATS` (sem a env, cai
 *      em `CONFERENCIA_ALERTA_WHATS`, a da Conferência de Vendas). Um aviso só
 *      por pedido — o webhook do gateway reentrega.
 *   2. LIBERAR (`liberar`): carimba quem conferiu e quando, e grava a nota
 *      que a ficha lê. Quem chama dispara a separação automática em seguida
 *      (este serviço não conhece a automática — sem aresta de volta).
 *   3. LISTAR o que está parado esperando a matriz (`pendentes`) — a fila que
 *      a tela de separação mostra no topo.
 *
 *  Este serviço NÃO segura card nenhum: quem segura é o `confirmRoute` e a
 *  `SeparacaoAutomaticaService`, lendo a mesma régua. Se o aviso falhar, o
 *  pedido continua seguro — e a fila da tela continua mostrando.
 * ═══════════════════════════════════════════════════════════════════════════
 */
@Injectable()
export class ConferenciaMatrizService {
  private readonly logger = new Logger(ConferenciaMatrizService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: RealtimeGateway,
    private readonly push: PushService,
    private readonly whatsapp: WhatsappService,
  ) {}

  /**
   * Fire-and-forget SEGURO: quem chama é o caminho do pagamento (webhook do
   * gateway). Nada aqui pode segurar nem derrubar o ack. Nunca lança.
   */
  avisarAoPagar(orderId: string): void {
    this.aoPagar(orderId).catch((e) =>
      this.logger.error(`[conferencia-matriz] aviso do pedido ${orderId} falhou: ${(e as Error)?.message}`),
    );
  }

  async aoPagar(orderId: string): Promise<{ avisado: boolean; motivo: string }> {
    const order: any = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true, wcOrderId: true, wcOrderNumber: true, source: true, status: true,
        totalAmount: true, paidAt: true, customerName: true, customerPhone: true,
        shippingMethod: true, paymentInfo: true, routingResult: true,
        conferidoMatrizEm: true, conferidoMatrizPor: true, conferenciaMatrizAvisadaEm: true,
      } as any,
    });
    if (!order) return { avisado: false, motivo: 'pedido-nao-encontrado' };
    if (!exigeConferenciaMatriz(order)) return { avisado: false, motivo: 'nao-exige' };
    if (!order.paidAt) return { avisado: false, motivo: 'nao-pago' };
    if (!(await conferenciaMatrizSeguraCard(this.prisma, order))) {
      return { avisado: false, motivo: 'ja-conferido-ou-roteado' };
    }

    // Guard atômico: o webhook reentrega e o reconcile também confirma — só
    // UM chamador ganha o direito de avisar.
    const ganhou = await (this.prisma as any).order.updateMany({
      where: { id: orderId, conferenciaMatrizAvisadaEm: null },
      data: { conferenciaMatrizAvisadaEm: new Date() },
    });
    if (!ganhou?.count) return { avisado: false, motivo: 'ja-avisado' };

    const numero = String(order.wcOrderNumber ?? order.wcOrderId ?? orderId);
    const total = reaisDaConferencia(order.totalAmount);
    const teto = reaisDaConferencia(tetoConferenciaMatriz());
    const pagamento = this.rotuloPagamento(order.paymentInfo);

    await this.historico(
      orderId,
      order.status,
      `🔒 AGUARDANDO CONFERÊNCIA DA MATRIZ — pedido do site acima de ${teto} (${total}${pagamento ? ` · ${pagamento}` : ''}). ` +
        `Nenhuma loja recebe card até a matriz conferir os dados da cliente e o pagamento e liberar na ficha do pedido.`,
    );
    this.logger.log(`[conferencia-matriz] ${numero} (${total}) segurado — matriz avisada`);

    const payload = {
      orderId,
      wcOrderId: order.wcOrderId,
      number: numero,
      total: Number(order.totalAmount ?? 0),
      customerName: order.customerName ?? '',
      pagamento,
    };
    try {
      this.gateway.emitToAdmins('conferencia-matriz:pendente', payload);
    } catch (e) {
      this.logger.warn(`[conferencia-matriz] socket falhou (${numero}): ${(e as Error)?.message}`);
    }

    this.push
      .sendToAdmins({
        title: `🔒 Conferir pedido #${numero} — ${total}`,
        body:
          `${order.customerName || 'Cliente'}${pagamento ? ` · ${pagamento}` : ''} · ` +
          `acima de ${teto}: confira os dados e o pagamento pra liberar a separação.`,
        tag: `conferencia-matriz-${orderId}`,
        icon: '/icon-192.png',
        requireInteraction: true,
        data: { url: `/pedidos/wc/${order.wcOrderId}`, orderId },
      } as any)
      .catch((e) => this.logger.warn(`[conferencia-matriz] push falhou (${numero}): ${e?.message ?? e}`));

    await this.avisarWhatsapp(order, numero, total, teto, pagamento);
    return { avisado: true, motivo: 'avisado' };
  }

  /**
   * A matriz conferiu: carimba quem e quando, e grava a nota que a ficha lê.
   * Idempotente — segundo clique devolve o carimbo que já existe.
   */
  async liberar(
    orderId: string,
    ator: { userId: string | null; nome: string | null },
  ): Promise<{ ok: true; jaEstava: boolean; conferidoEm: string; conferidoPor: string | null; numero: string }> {
    const order: any = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true, wcOrderId: true, wcOrderNumber: true, source: true, status: true, totalAmount: true,
        conferidoMatrizEm: true, conferidoMatrizPor: true,
      } as any,
    });
    if (!order) throw new NotFoundException('Pedido não encontrado.');
    const numero = String(order.wcOrderNumber ?? order.wcOrderId ?? orderId);
    if (String(order.status) === 'cancelled') {
      throw new BadRequestException(`Pedido ${numero} está cancelado — não há o que liberar.`);
    }
    if (order.conferidoMatrizEm) {
      return {
        ok: true,
        jaEstava: true,
        conferidoEm: new Date(order.conferidoMatrizEm).toISOString(),
        conferidoPor: order.conferidoMatrizPor ?? null,
        numero,
      };
    }

    const agora = new Date();
    const nome = ator?.nome ? String(ator.nome).trim() : null;
    const ganhou = await (this.prisma as any).order.updateMany({
      where: { id: orderId, conferidoMatrizEm: null },
      data: { conferidoMatrizEm: agora, conferidoMatrizPor: nome },
    });
    if (!ganhou?.count) {
      // Dois cliques ao mesmo tempo: o outro ganhou. Devolve o carimbo dele.
      const de: any = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: { conferidoMatrizEm: true, conferidoMatrizPor: true } as any,
      });
      return {
        ok: true,
        jaEstava: true,
        conferidoEm: new Date(de?.conferidoMatrizEm ?? agora).toISOString(),
        conferidoPor: de?.conferidoMatrizPor ?? null,
        numero,
      };
    }

    await this.historico(
      orderId,
      order.status,
      `${MARCA_CONFERENCIA_MATRIZ}: ${nome || 'a matriz'} conferiu os dados da cliente e o pagamento ` +
        `(${reaisDaConferencia(order.totalAmount)}).` +
        // Só o pedido que a trava segura é "liberado" — nos outros (ON-, live,
        // abaixo do teto) a nota é só o registro de quem conferiu.
        (exigeConferenciaMatriz(order) ? " Pedido LIBERADO pra separação." : ""),
      await this.userIdGravavel(ator?.userId ?? null),
    );
    this.logger.log(`[conferencia-matriz] ${numero} liberado por ${nome || '?'}`);
    try {
      this.gateway.emitToAdmins('conferencia-matriz:liberado', { orderId, wcOrderId: order.wcOrderId, number: numero });
    } catch {
      /* socket é cortesia */
    }
    return { ok: true, jaEstava: false, conferidoEm: agora.toISOString(), conferidoPor: nome, numero };
  }

  /**
   * A FILA: pedido do site pago, acima do teto, sem conferência e sem card.
   * É o que a tela de separação mostra no topo — vale mesmo se o aviso
   * (socket/push/WhatsApp) não chegou a ninguém.
   */
  async pendentes(): Promise<{
    ligada: boolean;
    teto: number;
    pedidos: Array<{ wcOrderId: number; number: string; total: number; customerName: string; pagoEm: string | null; pagamento: string | null }>;
  }> {
    const teto = tetoConferenciaMatriz();
    if (!conferenciaMatrizLigada()) return { ligada: false, teto, pedidos: [] };
    const rows: any[] = await (this.prisma as any).order.findMany({
      where: {
        source: ORIGEM_CONFERENCIA_MATRIZ,
        paidAt: { not: null },
        conferidoMatrizEm: null,
        routingResult: null,
        totalAmount: { gt: teto },
        status: { notIn: ['cancelled', 'shipped', 'delivered', 'separating', 'awaiting_payment'] },
        pickOrders: { none: {} },
        // A nota de 27/08 (botão antigo) vale como conferência.
        history: { none: { note: { contains: MARCA_CONFERENCIA_MATRIZ } } },
      },
      select: {
        id: true, wcOrderId: true, wcOrderNumber: true, source: true, totalAmount: true,
        customerName: true, paidAt: true, paymentInfo: true, conferidoMatrizEm: true, routingResult: true,
      },
      orderBy: { paidAt: 'asc' },
      take: 100,
    });
    return {
      ligada: true,
      teto,
      pedidos: rows
        // O banco compara Float; a régua compara centavos. Quem decide é ela.
        .filter((o) => situacaoConferenciaMatriz(o).seguraCard)
        .map((o) => ({
          wcOrderId: o.wcOrderId,
          number: String(o.wcOrderNumber ?? o.wcOrderId),
          total: Number(o.totalAmount ?? 0),
          customerName: o.customerName ?? '',
          pagoEm: o.paidAt?.toISOString?.() ?? null,
          pagamento: this.rotuloPagamento(o.paymentInfo),
        })),
    };
  }

  /** "PIX" · "Cartão 3x" — o que a matriz precisa ler antes de abrir o pedido. */
  private rotuloPagamento(raw: unknown): string | null {
    let pi: any = null;
    try {
      pi = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
    } catch {
      pi = null;
    }
    const m = String(pi?.method ?? '').toLowerCase();
    if (!m) return null;
    if (m.includes('pix')) return 'PIX';
    if (m.includes('card') || m.includes('cart') || m.includes('credit')) {
      const n = Number(pi?.installments) || 0;
      return n > 1 ? `Cartão ${n}x` : 'Cartão';
    }
    if (m.includes('boleto')) return 'Boleto';
    return m.toUpperCase();
  }

  private async avisarWhatsapp(order: any, numero: string, total: string, teto: string, pagamento: string | null) {
    const destinos = String(process.env.CONFERENCIA_MATRIZ_WHATS || process.env.CONFERENCIA_ALERTA_WHATS || '')
      .split(',')
      .map((n) => n.replace(/\D/g, ''))
      .filter((n) => n.length >= 10);
    if (!destinos.length) return;
    const base = String(process.env.FRONTEND_URL || '')
      .split(',')[0]
      .trim()
      .replace(/\/+$/, '');
    const texto =
      `🔒 *CONFERIR ANTES DE SEPARAR* — pedido do site acima de ${teto}\n\n` +
      `*#${numero}* · ${total}${pagamento ? ` · ${pagamento}` : ''}\n` +
      `Cliente: ${order.customerName || '—'}\n` +
      (order.shippingMethod ? `Entrega: ${order.shippingMethod}\n` : '') +
      `\nNenhuma loja recebeu este pedido. Confira os dados da cliente e o pagamento e libere na ficha:` +
      (base ? `\n${base}/pedidos/wc/${order.wcOrderId}` : '');
    for (const destino of destinos) {
      try {
        const r: any = await this.whatsapp.sendText(destino, texto);
        if (!r?.ok) this.logger.warn(`[conferencia-matriz] WhatsApp pra matriz falhou: ${r?.error ?? '?'}`);
      } catch (e) {
        this.logger.warn(`[conferencia-matriz] WhatsApp pra matriz falhou: ${(e as Error)?.message}`);
      }
    }
  }

  private async historico(orderId: string, status: string | null, note: string, userId: string | null = null) {
    try {
      await (this.prisma as any).orderHistory.create({
        data: { orderId, fromStatus: status ?? null, toStatus: status ?? null, note, userId },
      });
    } catch (e) {
      this.logger.warn(`[conferencia-matriz] histórico falhou (${orderId}): ${(e as Error)?.message}`);
    }
  }

  /** `order_history.user_id` tem FK pra `users` — id de token velho derrubaria a nota. */
  private async userIdGravavel(userId: string | null): Promise<string | null> {
    if (!userId) return null;
    try {
      const u = await (this.prisma as any).user.findUnique({ where: { id: userId }, select: { id: true } });
      return u?.id ?? null;
    } catch {
      return null;
    }
  }
}
