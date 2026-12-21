import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { DOMParser } from '@xmldom/xmldom';
import { PrismaService } from '../prisma/prisma.service';
import { SeparacaoAutomaticaService } from '../routing/separacao-automatica.service';
import { TransacaoExtrato, casarExtrato, erroDoPagbank, janelaPagbank } from '../common/extrato-pagbank';

/**
 * CONCILIADOR AUTOMÁTICO DE EXTRATO (20/08 — item 2 da Conferência de Vendas).
 *
 * Objetivo: carimbar sozinho o pedido de venda online quando o dinheiro
 * APARECE na conta PagBank — a matriz só olha o que sobrar.
 *
 * Fonte: API clássica de transações do PagSeguro/PagBank
 * (`ws.pagseguro.uol.com.br/v2/transactions`, email+token, resposta XML) —
 * a mesma credencial que o PagbankService já usa no teste de conexão.
 *
 * ⚠️ LIMITE HONESTO (medido em 21/12/2026): esta API lista VENDAS da conta —
 * cobranças do Flow (com `reference`) e cartão de maquininha/link de fora
 * (sem `reference`). PIX recebido direto pela CHAVE não aparece aqui: o
 * pedido pago assim continua na conferência humana. O log diz quantas
 * transações a API devolveu, pra ninguém confundir "não achou" com "não olhou".
 *
 * Regra de casamento (`common/extrato-pagbank.ts`, com spec):
 *   - transação PAGA (status 3/4) com valor IGUAL (±R$ 0,01) ao pedido;
 *   - data entre 12h antes e 48h depois da criação do pedido;
 *   - transação da PRÓPRIA venda (a `reference` começa pelo saleId) = carimba;
 *   - transação de OUTRA venda do Flow NUNCA prova pedido nenhum;
 *   - transação SEM DONO de mesmo valor é coincidência possível (a conta é
 *     uma só pra todas as lojas): NÃO carimba, só avisa no log. Quem quiser
 *     que carimbe liga `CONFERENCIA_EXTRATO_SEM_DONO=1` — carimbo libera a
 *     separação automática, então é decisão do dono, não default.
 *
 * 🚨 Ficou de 20/08 a 21/12/2026 sem conferir um pedido sequer: mandava a data
 * em UTC e o PagBank recusava todo ciclo (400 `13009`). Ver o cabeçalho do
 * `extrato-pagbank.ts`.
 *
 * Kill-switch: `CONFERENCIA_EXTRATO=0`.
 */

/** Teto de páginas (100 transações cada). 7 dias de dezembro = 6 páginas. */
const TETO_PAGINAS = 30;

@Injectable()
export class ConferenciaExtratoService {
  private readonly logger = new Logger(ConferenciaExtratoService.name);
  private ultimoErro: string | null = null;
  private ultimoSemDono = '';

  constructor(
    private readonly prisma: PrismaService,
    private readonly http: HttpService,
    private readonly separacaoAutomatica: SeparacaoAutomaticaService,
  ) {}

  private ligado(): boolean {
    return String(process.env.CONFERENCIA_EXTRATO ?? '').trim() !== '0';
  }

  /** Transação sem dono, casada só por valor, também carimba? Default NÃO. */
  private aceitaSemDono(): boolean {
    return String(process.env.CONFERENCIA_EXTRATO_SEM_DONO ?? '').trim() === '1';
  }

  @Cron('*/30 * * * *', { name: 'conferencia-extrato' })
  async conciliar(): Promise<void> {
    if (!this.ligado()) return;
    try {
      // Candidatos: pedidos dos últimos 7 dias, sem conferência e não cancelados.
      const desde = new Date(Date.now() - 7 * 24 * 3600 * 1000);
      const candidatos: any[] = await (this.prisma as any).order.findMany({
        where: {
          source: 'pdv_online',
          vendaConferidaEm: null,
          status: { not: 'cancelled' },
          wcDateCreated: { gte: desde },
        },
        select: {
          id: true, wcOrderNumber: true, totalAmount: true, wcDateCreated: true, checkoutInfo: true,
        },
      });
      if (!candidatos.length) return;

      const txs = await this.buscarTransacoesPagas(desde);
      if (txs === null) return; // erro já logado (uma vez por motivo)
      if (!txs.length) {
        this.logger.log(
          `[extrato] API respondeu mas 0 transações pagas na janela — se os PIX manuais ` +
            `caem em outra conta, este conciliador nunca vai achá-los`,
        );
        return;
      }

      const pedidos = candidatos.map((o) => ({
        id: String(o.id),
        total: Number(o.totalAmount) || 0,
        criadoEm: new Date(o.wcDateCreated),
        saleId: this.saleIdDoPedido(o.checkoutInfo),
        numero: String(o.wcOrderNumber ?? o.id),
      }));
      const casamentos = casarExtrato(pedidos, txs);
      const aceitaSemDono = this.aceitaSemDono();

      let carimbados = 0;
      const semDono: string[] = [];
      for (const { pedido, tx, dono } of casamentos) {
        if (dono === 'sem-dono' && !aceitaSemDono) {
          semDono.push(`${pedido.numero} (R$ ${tx.valor.toFixed(2)}, transação ${tx.code})`);
          continue;
        }
        await (this.prisma as any).order.update({
          where: { id: pedido.id },
          data: {
            vendaConferidaEm: new Date(),
            vendaConferidaPor: 'extrato PagBank (auto)',
          },
        });
        const origem =
          dono === 'propria'
            ? 'cobrança desta própria venda'
            : 'transação sem referência do Flow, casada por valor';
        await (this.prisma as any).orderHistory
          .create({
            data: {
              orderId: pedido.id,
              note:
                `Pagamento CONFERIDO automaticamente no extrato PagBank: transação ${tx.code} ` +
                `de R$ ${tx.valor.toFixed(2)} em ${tx.data.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })} ` +
                `(${origem}).`,
            },
          })
          .catch(() => null);
        carimbados++;
        this.separacaoAutomatica.disparar(pedido.id, 'conferencia-extrato');
        this.logger.log(`[extrato] ${pedido.numero} conferido pela transação ${tx.code} (R$ ${tx.valor.toFixed(2)}, ${origem})`);
      }
      if (carimbados) this.logger.log(`[extrato] ciclo: ${carimbados} pedido(s) conferido(s) automaticamente`);
      this.avisarSemDono(semDono);
      this.ultimoErro = null;
    } catch (e: any) {
      this.avisarUmaVez(`ciclo falhou: ${e?.message || e}`);
    }
  }

  /** `pdvSaleId` do checkoutInfo — a venda do PDV que gerou o pedido. */
  private saleIdDoPedido(checkoutInfo: unknown): string | null {
    try {
      const id = JSON.parse(String(checkoutInfo || '{}'))?.pdvSaleId;
      return id ? String(id) : null;
    } catch {
      return null;
    }
  }

  /** Transações PAGAS (status 3/4) da janela. null = erro (já logado). */
  private async buscarTransacoesPagas(desde: Date): Promise<TransacaoExtrato[] | null> {
    const cfg: any = await (this.prisma as any).pagbankConfig.findFirst().catch(() => null);
    const email = String(cfg?.email || '').trim();
    const token = String(cfg?.bearerToken || '').trim();
    if (!email || !token) {
      this.avisarUmaVez('sem email/token do PagBank na config — conciliador parado');
      return null;
    }
    // A janela é calculada UMA vez: paginar com a data final andando embaralha as páginas.
    const { initialDate, finalDate } = janelaPagbank(desde);
    const out: TransacaoExtrato[] = [];
    try {
      for (let page = 1; ; page++) {
        const url =
          `https://ws.pagseguro.uol.com.br/v2/transactions` +
          `?email=${encodeURIComponent(email)}&token=${encodeURIComponent(token)}` +
          `&initialDate=${initialDate}&finalDate=${finalDate}` +
          `&maxPageResults=100&page=${page}`;
        const r = await firstValueFrom(
          this.http.get(url, { timeout: 20000, responseType: 'text' as any }),
        );
        const doc = new DOMParser().parseFromString(String(r.data || ''), 'text/xml');
        const nodes = doc.getElementsByTagName('transaction');
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes.item(i)!;
          const pega = (tag: string) => {
            const el = n.getElementsByTagName(tag).item(0);
            return el?.textContent?.trim() || '';
          };
          const status = pega('status');
          if (status !== '3' && status !== '4') continue; // só Paga/Disponível
          const valor = Number(pega('grossAmount'));
          const data = new Date(pega('date'));
          const code = pega('code');
          if (!code || !Number.isFinite(valor) || isNaN(data.getTime())) continue;
          out.push({ code, valor, data, reference: pega('reference') || null });
        }
        const totalPages = Number(
          doc.getElementsByTagName('totalPages').item(0)?.textContent || '1',
        );
        if (totalPages > TETO_PAGINAS) {
          // Lista incompleta esconde ambiguidade: melhor não conferir nada neste ciclo.
          this.avisarUmaVez(
            `a janela de 7 dias tem ${totalPages} páginas de transações (teto ${TETO_PAGINAS}) — ` +
              `ciclo abortado pra não casar com lista incompleta; subir TETO_PAGINAS`,
          );
          return null;
        }
        if (page >= totalPages) break;
      }
      this.logger.log(`[extrato] PagBank devolveu ${out.length} transação(ões) paga(s) na janela de 7 dias`);
      return out;
    } catch (e: any) {
      const st = e?.response?.status;
      const detalhe = erroDoPagbank(e?.response?.data) || e?.message || String(e);
      this.avisarUmaVez(
        `API de transações respondeu ${st ?? 'erro de rede'} (${detalhe}) — ` +
          `se for 401/403, o token da config não vale pra API clássica`,
      );
      return null;
    }
  }

  /** Pedido com transação sem dono de mesmo valor: avisa quando a lista MUDA. */
  private avisarSemDono(lista: string[]): void {
    const chave = lista.join(' | ');
    if (chave === this.ultimoSemDono) return;
    this.ultimoSemDono = chave;
    if (!lista.length) return;
    this.logger.warn(
      `[extrato] ${lista.length} pedido(s) com transação SEM DONO de mesmo valor — NÃO carimbado(s), ` +
        `fica(m) pra conferência humana (CONFERENCIA_EXTRATO_SEM_DONO=1 carimba): ${chave}`,
    );
  }

  /** Loga cada motivo de erro UMA vez (cron de 30min não pode virar spam). */
  private avisarUmaVez(motivo: string): void {
    if (this.ultimoErro === motivo) return;
    this.ultimoErro = motivo;
    this.logger.warn(`[extrato] ${motivo}`);
  }
}
