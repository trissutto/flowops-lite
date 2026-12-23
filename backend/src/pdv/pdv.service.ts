import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { escritaGigaBloqueada } from '../common/replica-giga';
import { selecionarPecasDoPedido } from '../common/pedido-online-parcial';
import { startOfDayBR, startOfNextDayBR, startOfDayBRFromYmd, endOfDayBRFromYmd } from '../lib/date-br';
import { ErpService } from '../erp/erp.service';
import { WincredCatalogService } from '../wincred-mirror/wincred-catalog.service';
import { CashService } from './cash.service';
import { NfceService } from './nfce.service';
import { PromoCampanhaService } from '../promo-config/promo-campanha.service';
import { totalDoItemComDesconto } from '../common/promo-por-termo';
import { PROMO_ANTIGOS, decidirAntigos, rotuloAntigos, totalDoItemAntigos } from '../common/promo-antigos';
import { AccessPolicyService } from '../access-policy/access-policy.service';
import { ConveniosService } from '../convenios/convenios.service';
import { validateMinLevel } from '../auth/auth-levels.util';
import * as crypto from 'crypto';
import { CashbackService } from '../cashback/cashback.service';
import { PedidoOnlineService } from './pedido-online.service';
import { faltandoDadosClienteOnline } from '../common/dados-cliente-online';
import { motivoLojaCanalSemEntrega, vendaViraPedidoOnline } from '../common/venda-vira-pedido-online';
import { ehItemSemEstoque } from '../common/item-sem-estoque';
import { SQL_SEM_LOJA_CANAL, ehLojaCanal } from '../common/loja-canal';
import { ORIGEM_LINK_PAGBANK, TIPO_LINK_PAGBANK, ehOrigemVendaOnline } from '../common/link-pagamento-pagbank';
import {
  assumirAtendimentoCarrinho,
  atendimentosAtivosCarrinho,
  baixasPorChave,
  carrinhoTetoNascimento,
  chaveCarrinhoContato,
  chaveCarrinhoPedido,
  listarBaixas,
  reabrirCarrinhoBaixado,
  registrarBaixaCarrinho,
} from '../common/carrinho-abandonado';

/**
 * PdvService — frente de caixa (MVP).
 *
 * Fluxo:
 *   1. createSale(storeCode) → abre venda OPEN
 *   2. addItem(saleId, sku/ean) → busca produto Giga + adiciona snapshot
 *   3. updateItemQty / removeItem (se vendedora errou)
 *   4. finalize(saleId, payment) → status=finalized + (futuro) emite NFC-e
 *   5. cancel(saleId) → status=cancelled
 *
 * NFC-e: por enquanto STUB (gera XML preview mas não envia SEFAZ).
 * Pra emitir de verdade, integrar com FocusNFe/WebMania OU implementar
 * cliente SEFAZ direto (Fase 3).
 */

/**
 * Uma linha da lista "Carrinhos" do PDV.
 *
 * As DUAS fontes de abandono do site preenchem o MESMO shape de propósito — a
 * tela mostra as duas juntas numa lista só e ramifica apenas no `source`:
 *
 *   'ecommerce'         → `Order` não pago. Tem `order_id` e número LP-xxxxxx.
 *   'ecommerce-contact' → `CheckoutRecovery`: a cliente informou nome e
 *                         WhatsApp na etapa 1 e saiu antes de criar pedido.
 *                         Sem `order_id`; quem importa a venda é `recovery_id`.
 */
/**
 * Telefone virado em CHAVE — a mesma normalização de `CarrinhoAtendimento`
 * (só dígitos, sem o 55 da frente). Idempotente: aceita `(13) 99621-8277`,
 * `13996218277` e `5513996218277` e devolve sempre a mesma coisa.
 */
const soDigitosFonePdv = (v: unknown) =>
  String(v ?? '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');

type CarrinhoDoPdv = {
  /** ⚠️ Sintético (970.000.000 + posição) nas linhas de contato — só `key` de tela. */
  id: number;
  /** Chave ESTÁVEL da linha (`pedido:`/`contato:`) — é por ela que se dá baixa. */
  chave: string;
  /** Nascimento da linha: é sobre ele que corre a espera de 1h. */
  criado_em: string | null;
  order_id: number | null;
  order_number: string | null;
  recovery_id?: string;
  first_name: string;
  last_name: string;
  email: string;
  phone: string;
  cart_total: number;
  items_count: number;
  /**
   * As peças que ela escolheu, no formato da casa (REF · COR TAM) — o modal
   * lista até 4 sob o nome da cliente. Mesma montagem da retaguarda
   * (`abandoned-carts.service`): as duas telas trabalham a MESMA fila e não
   * podem contar histórias diferentes sobre o mesmo carrinho.
   */
  cart_items: Array<{ name: string; sku: string | null; quantity: number }>;
  time: string | null;
  utmCampaign: string | null;
  source: 'ecommerce' | 'ecommerce-contact';
  /**
   * Alguém JÁ está falando com esta cliente (a matriz na aba Carrinhos ou
   * outra loja no PDV). Vem por TELEFONE: vale pra pessoa, não pra linha.
   */
  atendimento?: { por: string; desde: string | null } | null;
};

@Injectable()
export class PdvService {
  private readonly logger = new Logger(PdvService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly erp: ErpService,
    private readonly catalog: WincredCatalogService,
    private readonly cash: CashService,
    private readonly nfce: NfceService,
    private readonly promoCampanha: PromoCampanhaService,
    private readonly accessPolicy: AccessPolicyService,
    private readonly convenios: ConveniosService,
    private readonly cashback: CashbackService,
    private readonly pedidoOnline: PedidoOnlineService,
  ) {}

  /**
   * A campanha em uma frase pro PDV: o botão da venda e a consulta mostram o
   * nome e o % que a matriz gravou — "Inverno 30%" não fica escrito no front.
   */
  async campanhaDoPdv() {
    const regra = await this.promoCampanha.regra();
    const { ativa, nome, pct, cadastroAte, valeNoSite } = regra.config;
    return {
      // `ativa` aqui é o que VALE AGORA (ligada E dentro da vigência) — é o que
      // habilita o botão da venda. `agendada` = ligada na retaguarda esperando
      // a janela abrir (Black Friday gravada na véspera).
      ativa: regra.ligada,
      agendada: ativa && !regra.ligada,
      vigencia: regra.vigenciaTexto,
      cadastroAte,
      // O site aplica a mesma campanha? (26/11/2026: a Black Friday é só do caixa.)
      valeNoSite,
      nome,
      pct,
      rotulo: `${nome} ${pct}%`,
    };
  }

  /**
   * CONSULTA DE PROMOÇÃO (dono 01/08; campanha por termo desde 15/09/2026) —
   * bipa a peça e responde se ela entra na campanha, SEM lançar nada na venda.
   *
   * A resposta sai da MESMA régua que a venda aplica (`applyAutoDiscounts`) e
   * que o site cobra: o termo que casou, ou a exceção de quem tirou/pôs a
   * família na mão — com nome, loja e data, pra vendedora não desfazer a
   * decisão de outra loja sem saber que ela existe.
   */
  async consultarPromocao(codigo: string) {
    const termo = String(codigo || '').trim();
    if (!termo) throw new BadRequestException('Bipe ou digite o código da peça');

    const info = await this.catalog.getPdvProductInfo(termo);
    if (!info) {
      return { achou: false, termo };
    }

    const regra = await this.promoCampanha.regra();
    const linha = (await this.promoCampanha.linhasPorCodigo([info.sku])).get(String(info.sku)) ?? {
      codigo: String(info.sku), ref: info.ref, descricao: info.descricao, descricaoPdv: null, grupo: null, preco: info.preco,
    };
    const d = regra.decidir(linha);
    const { nome, pct } = regra.config;
    // "Ativa" pra consulta = vale AGORA (ligada e dentro da vigência).
    const ativa = regra.ligada;

    let motivo: string;
    if (!ativa) {
      motivo = regra.config.ativa
        ? `A campanha ${nome} está ${regra.motivoDesligada} — a peça sai pelo preço da loja.`
        : 'Nenhuma campanha ligada agora — a peça sai pelo preço da loja.';
    }
    else if (d.excecao?.decisao === 'fora') motivo = `Tirada da campanha ${nome} na mão — dá pra pôr só nesta venda com o ⬆️ do item.`;
    else if (d.excecao?.decisao === 'dentro') motivo = `A matriz pôs esta peça na campanha ${nome} na mão.`;
    else if (d.exclusao) motivo = `Fora: a descrição tem "${d.exclusao}", palavra que a campanha ${nome} exclui — dá pra pôr só nesta venda com o ⬆️.`;
    else if (d.criterio === 'basico') motivo = `Fora: peça da linha BÁSICA (Classificação) — dá pra pôr só nesta venda com o ⬆️ do item.`;
    else if (d.termo) motivo = `Entra: a descrição tem "${d.termo}".`;
    else if (d.estrutura) motivo = `Entra: está no ${d.estrutura}.`;
    else if (d.criterio === 'cadastro') motivo = `Entra: ${d.motivo}.`;
    else if (regra.config.cadastroAte) motivo = `Fora da promoção: ${d.motivo} — dá pra pôr só nesta venda com o ⬆️ do item.`;
    else motivo = `Nenhum termo nem grupo da campanha ${nome} — fora da promoção.`;

    const preco = Number(info.preco) || 0;
    return {
      achou: true,
      sku: info.sku,
      ref: info.ref || null,
      descricao: info.descricao,
      cor: info.cor,
      tamanho: info.tamanho,
      // A data de cadastro saiu junto com a régua do 50% (15/09) e a loja
      // continuou bipando aqui pra saber "quando essa peça chegou" (19/10).
      dataCadastro: info.dataCadastro ?? null,
      campanha: { ativa, nome, pct },
      entra: d.entra,
      motivo,
      termo: d.termo,
      excecao: d.excecao,
      // A loja só TIRA — e só o que entrou por termo. Pôr na campanha é dar
      // desconto, e desfazer a inclusão que a matriz fez é decisão dela.
      podeTirar: ativa && d.entra && !d.excecao,
      preco,
      precoPromo: d.entra ? regra.precoComDesconto(preco) : preco,
    };
  }

  /**
   * "NÃO É INVERNO" (dono, 15/09/2026) — a vendedora identifica o erro do
   * termo e tira a FAMÍLIA da campanha na rede toda: todas as cores, todas as
   * lojas e o site. Fica com o nome dela, a loja e o motivo; a matriz vê em
   * /retaguarda/promocoes-config e devolve com um clique se foi engano.
   *
   * Com `saleId`, a venda aberta recalcula na hora e volta pronta — a peça
   * bipada já sai pelo preço cheio.
   *
   * Só TIRA. Pôr na campanha é dar desconto — isso é da matriz.
   */
  async tirarDaCampanha(input: {
    codigo: string;
    motivo?: string | null;
    saleId?: string | null;
    usuario?: string | null;
    storeCode?: string | null;
  }) {
    const codigo = String(input.codigo || '').trim();
    if (!codigo) throw new BadRequestException('Bipe ou digite o código da peça');

    const info = await this.catalog.getPdvProductInfo(codigo);
    if (!info) throw new NotFoundException(`Peça ${codigo} não encontrada no catálogo`);
    const atual = await this.promoCampanha.decidirCodigo(String(info.sku));
    if (!atual) throw new NotFoundException(`Peça ${info.sku} não encontrada no catálogo`);
    const { regra, decisao } = atual;
    if (!regra.ligada) {
      throw new BadRequestException(
        regra.config.ativa ? `A campanha ${regra.config.nome} está ${regra.motivoDesligada}.` : 'Nenhuma campanha ligada agora.',
      );
    }
    if (decisao.excecao?.decisao === 'dentro') {
      throw new BadRequestException(
        `A matriz pôs esta peça na campanha ${regra.config.nome} na mão — pra tirar, fale com a matriz.`,
      );
    }

    let sale: any = null;
    if (input.saleId) {
      sale = await (this.prisma as any).pdvSale.findUnique({
        where: { id: input.saleId },
        select: { id: true, status: true, storeCode: true },
      });
      if (!sale) throw new NotFoundException('Venda não encontrada');
      if (sale.status !== 'open') throw new BadRequestException('Venda já fechada');
    }

    let excecao = decisao.excecao;
    if (decisao.entra) {
      const r = await this.promoCampanha.gravarExcecao({
        codigo: String(info.sku),
        decisao: 'fora',
        motivo: input.motivo,
        origem: 'pdv',
        storeCode: input.storeCode || sale?.storeCode || null,
        usuario: input.usuario,
      });
      excecao = r.excecao;
    }

    if (sale) {
      await this.applyAutoDiscounts(sale.id);
      await this.recalcTotals(sale.id);
    }
    return {
      ok: true,
      jaEstavaFora: !decisao.entra,
      chave: decisao.chave,
      excecao,
      sale: sale ? await this.getSale(sale.id) : undefined,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // VENDA — ciclo de vida
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Cria nova venda OPEN. Vendedora pode ter várias OPEN simultâneas
   * (ex: troca enquanto outra cliente espera).
   */
  async createSale(input: {
    storeCode: string;
    storeId?: string;
    vendedorUserId?: string;
    vendedorName?: string;
    sellerId?: string;
    sellerName?: string;
    /** MODO TREINAMENTO — quando true, venda inteira é "fake" pra prática */
    isTraining?: boolean;
  }) {
    if (!input.storeCode) throw new BadRequestException('storeCode obrigatório');
    const store = await this.prisma.store.findUnique({
      where: { code: input.storeCode },
      select: { code: true, name: true },
    });
    if (!store) throw new BadRequestException(`Loja ${input.storeCode} não cadastrada`);

    // Vincula a sessão de caixa atual (se houver). Ainda permite criar
    // venda sem caixa aberto (rascunho), mas finalize() vai exigir.
    const cashSession = await this.cash.getCurrentSession(store.code);

    const sale = await (this.prisma as any).pdvSale.create({
      data: {
        storeCode: store.code,
        storeName: store.name,
        cashSessionId: cashSession?.id || null,
        vendedorUserId: input.vendedorUserId || null,
        vendedorName: input.vendedorName || null,
        sellerId: input.sellerId || null,
        sellerName: input.sellerName || null,
        status: 'open',
        isTraining: !!input.isTraining,
      },
    });
    return sale;
  }

  /**
   * CARRINHOS ABANDONADOS DO SITE NOVO, pra lista do PDV (17/08).
   *
   * ⚠️ NÃO usa o `AbandonedCartsService`: importar o módulo dele no PdvModule
   * criaria import de módulo novo — foi exatamente isso que derrubou o boot em
   * 07/08 (ver o aviso no `pdv.module.ts`). Mesmo padrão do
   * `PagarmeLinkReconcileService`: lê a tabela pelo Prisma, que este módulo já
   * tem.
   *
   * Também é DE PROPÓSITO mais simples que o `listEcommercePending` da
   * retaguarda: aquele agrega plugin do WP + stats. O PDV só precisa de quem
   * tem peça com SKU nosso — o único carrinho que dá pra montar venda
   * automática.
   *
   * "Carrinho abandonado" = pedido do site novo que nunca foi pago. O piso de
   * idade (mesma env `PIX_RESGATE_MIN` do resgate de PIX) evita cutucar quem
   * está com o QR Code aberto na tela nesse instante — alarme falso aqui faz a
   * vendedora ligar pra cliente no meio do pagamento.
   *
   * ⚠️ SÃO DUAS FONTES, NÃO UMA (18/08). Esta lista nasceu só com `Order` e
   * escondia METADE do abandono do site:
   *
   *   `Order` (source='ecommerce')  → a cliente chegou a tocar no PIX/cartão.
   *   `CheckoutRecovery`            → a cliente digitou nome e WhatsApp na
   *                                   etapa 1 e saiu antes de gerar pedido.
   *
   * A segunda é a que a loja MAIS trabalha — é a que responde no WhatsApp — e
   * ela não existia aqui. A vendedora abria "Carrinhos", não achava a cliente
   * com quem estava conversando, e ia fechar por fora (o buraco que este modal
   * existe pra tapar). Foi o caso relatado pelo dono em 18/08: contato
   * capturado, cliente querendo finalizar, nome que não aparecia no PDV.
   *
   * Dedup igual ao da retaguarda: fora quem já tem pedido na MESMA sessão ou
   * no MESMO telefone — senão a mesma cliente aparece duas vezes e é abordada
   * duas vezes.
   */
  async listarCarrinhosAbandonados(status = 'abandoned') {
    const where: any = { source: 'ecommerce' };
    if (status === 'recovered') {
      where.paidAt = { not: null };
    } else if (status !== 'all') {
      where.paidAt = null;
      where.status = { not: 'cancelled' };
      // A espera vem de `common/carrinho-abandonado` — a MESMA da retaguarda.
      // Era 30min aqui (`PIX_RESGATE_MIN`) e efetivamente zero lá; o dono viu
      // carrinho de 14 minutos na tela e mandou subir pra 1h (25/08).
      where.createdAt = { lte: carrinhoTetoNascimento() };
      // Cartão em análise de antifraude NÃO é abandono: a cliente já pagou e
      // está esperando a aprovação. Mesma regra da lista da retaguarda.
      where.NOT = [{ paymentInfo: { contains: '"cartaoEmAnalise":true' } }];
    }

    const pedidos: any[] = await (this.prisma as any).order.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        wcOrderId: true,
        wcOrderNumber: true,
        customerName: true,
        customerEmail: true,
        customerPhone: true,
        totalAmount: true,
        createdAt: true,
        utmCampaign: true,
        trackingInfo: true,
        items: { select: { productName: true, sku: true, quantity: true } },
      },
    });

    const items: CarrinhoDoPdv[] = pedidos.map((o) => {
      const nome = String(o.customerName ?? '').trim();
      const sp = nome.indexOf(' ');
      // As peças na linha (dono, 26/08: "não aparece qual peça, cor e tamanho").
      // O modal do PDV já desenhava `cart_items` — era ESTA rota que não mandava
      // (selecionava só `quantity`). Mesma montagem da retaguarda: o nome do
      // item do pedido já sai completo do checkout.
      const cartItems = (o.items || []).map((it: any) => ({
        name: String(it.productName || it.sku || 'peça'),
        sku: it.sku != null ? String(it.sku) : null,
        quantity: Number(it.quantity ?? 1),
      }));
      return {
        id: Number(o.wcOrderId),
        chave: chaveCarrinhoPedido(o.wcOrderId),
        criado_em: o.createdAt ? o.createdAt.toISOString() : null,
        order_id: Number(o.wcOrderId),
        order_number: o.wcOrderNumber ?? null,
        first_name: sp > 0 ? nome.slice(0, sp) : nome,
        last_name: sp > 0 ? nome.slice(sp + 1) : '',
        email: o.customerEmail ?? '',
        phone: o.customerPhone ?? '',
        cart_total: Number(o.totalAmount ?? 0),
        items_count: cartItems.reduce((s, i) => s + i.quantity, 0),
        cart_items: cartItems,
        time: o.createdAt ? o.createdAt.toISOString() : null,
        // A campanha só existe no carrinho — é o que liga a venda ao anúncio.
        utmCampaign: o.utmCampaign ?? null,
        source: 'ecommerce' as const,
      };
    });

    const contatos = await this.listarContatosCapturados(status, pedidos);
    // Contato vem PRIMEIRO: é o abandono mais fresco (etapa 1 do checkout) e
    // o que a loja está trabalhando no WhatsApp agora.
    items.unshift(...contatos);

    /**
     * QUEM JÁ TEVE BAIXA SAI DA FILA (dono, 25/08).
     *
     * A operadora ligou, ouviu "achei caro" e registrou o motivo. Manter a
     * linha aqui faz a próxima menina ligar pra ouvir a mesma coisa — alarme
     * falso repetido, que é o que mata a confiança na fila inteira.
     *
     * Mesma leitura da retaguarda (`common/carrinho-abandonado`): as duas
     * telas trabalham a MESMA fila e não podem discordar sobre quem está nela.
     */
    const baixas = await baixasPorChave(
      this.prisma as any,
      items.map((i) => i.chave),
      (m) => this.logger.warn(m),
    );
    const abertos = baixas.size ? items.filter((i) => !baixas.has(i.chave)) : items;

    /**
     * QUEM JÁ ESTÁ FALANDO COM ELA — a mesma tag da aba Carrinhos da matriz.
     *
     * A fila é UMA só e agora tem dois botões de WhatsApp apontando pra ela (o
     * da retaguarda e o do PDV). Sem trazer a marca pra cá, a loja abriria a
     * conversa por cima de quem já está atendendo — e a cliente receberia a
     * segunda mensagem da mesma casa, cobrando o mesmo carrinho.
     */
    const atendimentos = await atendimentosAtivosCarrinho(this.prisma as any, (m) =>
      this.logger.warn(m),
    );
    if (atendimentos.ativos.length) {
      const porFone = new Map(atendimentos.ativos.map((a: any) => [a.telefone, a]));
      for (const it of abertos) {
        const a: any = porFone.get(soDigitosFonePdv(it.phone));
        if (a) it.atendimento = { por: a.por, desde: a.desde ?? null };
      }
    }

    return { items: abertos, total: abertos.length };
  }

  /**
   * A OUTRA METADE DO ABANDONO: a cliente que informou nome e WhatsApp na
   * etapa 1 do checkout e saiu antes de criar pedido (`CheckoutRecovery`).
   *
   * Não tem `Order`, então não tem `order_id` — a venda é importada pelo
   * `recovery_id` (uuid). ⚠️ O `id` numérico daqui é SINTÉTICO e derivado da
   * POSIÇÃO na lista (mesma convenção da retaguarda, faixa 970.000.000+): ele
   * serve de `key` na tela e NADA MAIS. Usar esse número pra buscar no banco
   * pega outra pessoa assim que a ordenação mudar.
   */
  private async listarContatosCapturados(
    status: string,
    pedidos: any[],
  ): Promise<CarrinhoDoPdv[]> {
    const where: any = {};
    if (status === 'recovered') where.status = 'converted';
    else if (status !== 'all') {
      where.status = 'active';
      /**
       * A ESPERA DE 1H TAMBÉM VALE AQUI — e é justamente aqui que ela faltava.
       *
       * A captura grava no primeiro campo preenchido do checkout: a linha
       * nascia junto com a digitação do telefone e já aparecia como "carrinho
       * abandonado", com botão de WhatsApp, enquanto a cliente ainda estava na
       * tela de pagamento (o que o dono viu em 25/08 às 11:55).
       *
       * Corta por `createdAt` (início da inserção dos dados), não por
       * `updatedAt`: este último sobe a cada tecla e adiaria o carrinho pra
       * sempre enquanto ela mexesse na sacola.
       */
      where.createdAt = { lte: carrinhoTetoNascimento() };
    }

    const capturas: any[] = await (this.prisma as any).checkoutRecovery.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
    if (!capturas.length) return [];

    // Dedup contra os pedidos que já estão na lista — mesma sessão OU mesmo
    // telefone. A sessão do site morre em 30min de inatividade mas o rascunho
    // do checkout sobrevive: quem volta 40 minutos depois pra pagar gera duas
    // chaves, e as duas apareceriam. O telefone é a identidade real.
    const soDigitos = (v: unknown) =>
      String(v ?? '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
    const sessoes = new Set(
      pedidos
        .map((o: any) => {
          try { return JSON.parse(o.trackingInfo || '{}').session_id; } catch { return null; }
        })
        .filter(Boolean),
    );
    const fones = new Set(
      pedidos.map((o: any) => soDigitos(o.customerPhone)).filter((p: string) => p.length >= 10),
    );

    /**
     * Já virou venda no PDV (importada antes) → sai da lista de pendências. A
     * venda existe e está na tela dela; repetir aqui é alarme falso, e alarme
     * falso mata a confiança na lista inteira.
     *
     * 🚨 VENDA CANCELADA NÃO SEGURA O CARRINHO (25/08). O filtro não olhava o
     * status: bastava EXISTIR uma venda vinculada pra linha sumir — inclusive
     * quando ela tinha sido cancelada, e a peça portanto NÃO foi vendida. A
     * cliente sumia da fila do PDV de todas as lojas e, na retaguarda (onde a
     * linha continuava), o botão "Fechar esta venda no PDV" respondia 400
     * "este carrinho JÁ virou venda". Carrinho invisível de um lado e
     * intocável do outro: o único caminho que sobrava era fechar por fora, que
     * é exatamente o buraco que este botão existe pra tapar.
     *
     * Medido em produção no dia: 2 capturas ativas nessa situação
     * (R$ 199,70 e R$ 139,80), as duas com a venda cancelada e nenhuma baixa.
     *
     * 🚨 VENDA ABERTA VAZIA TAMBÉM NÃO SEGURA. Quando NENHUMA peça resolve
     * (REF fora do catálogo, cor/tamanho que sumiu), a venda nasce aberta e
     * SEM ITEM — não há nada na tela de ninguém pra fechar, e o carrinho
     * sumia da fila do mesmo jeito. Medido: 1 captura de 21/08 (R$ 69,90)
     * escondida atrás de uma venda aberta com zero item desde 24/08. Reabrir a
     * linha não duplica venda: quem clicar recebe de volta a MESMA venda
     * aberta (ver `importarContatoCapturado`).
     */
    const vendasLigadas: any[] = await (this.prisma as any).pdvSale.findMany({
      where: {
        carrinhoRecoveryId: { in: capturas.map((r: any) => r.id) },
        status: { not: 'cancelled' },
      },
      select: { carrinhoRecoveryId: true, status: true, _count: { select: { items: true } } },
    });
    const jaImportados = new Set(
      vendasLigadas
        .filter((s: any) => s.status !== 'open' || Number(s._count?.items ?? 0) > 0)
        .map((s: any) => s.carrinhoRecoveryId),
    );

    return capturas
      .filter(
        (r: any) =>
          !sessoes.has(r.sessionId) &&
          !fones.has(soDigitos(r.telefone)) &&
          !jaImportados.has(r.id),
      )
      .map((r: any, index: number) => {
        const nome = String(r.nome ?? '').trim();
        const sp = nome.indexOf(' ');
        const itens = Array.isArray(r.items) ? r.items : [];
        // COR E TAMANHO NA LINHA — a captura grava `color`/`size` soltos e o
        // `name` vem sem eles. Formato da casa REF · COR TAM, a MESMA montagem
        // da retaguarda (carimbo de 17/08): é o que deixa a vendedora conferir
        // a arara antes de ligar.
        const cartItems = itens.map((it: any) => {
          const cor = String(it.color || '').trim();
          const tam = String(it.size || '').trim();
          const variacao = [cor, tam].filter(Boolean).join(' ');
          return {
            name: String(it.name || it.productId || 'peça') + (variacao ? ` · ${variacao}` : ''),
            sku: it.productId != null ? String(it.productId) : null,
            quantity: Number(it.quantity ?? 1),
          };
        });
        return {
          id: 970_000_000 + index,
          chave: chaveCarrinhoContato(r.id),
          criado_em: r.createdAt?.toISOString?.() ?? null,
          recovery_id: r.id,
          order_id: null,
          order_number: null,
          first_name: sp > 0 ? nome.slice(0, sp) : nome,
          last_name: sp > 0 ? nome.slice(sp + 1) : '',
          // A captura pede nome e WhatsApp e mais nada — e-mail, CPF e
          // endereço a vendedora vai ter que pedir pra fechar venda online.
          email: '',
          phone: r.telefone ?? '',
          cart_total: Number(r.subtotal ?? 0),
          items_count: cartItems.reduce((s, i) => s + i.quantity, 0),
          cart_items: cartItems,
          time: r.updatedAt?.toISOString?.() ?? null,
          utmCampaign:
            (r.attribution as any)?.utm_campaign ?? (r.attribution as any)?.campaign ?? null,
          source: 'ecommerce-contact' as const,
        };
      });
  }

  /**
   * BAIXA DO CARRINHO PELO PDV — a loja que atende é quem ouve o motivo.
   *
   * Mesma função da retaguarda (`common/carrinho-abandonado`), pra não haver
   * duas réguas do que é "não convertido". Quem pode chamar está travado no
   * controller, na mesma lista de lojas que enxerga a fila.
   */
  async marcarCarrinhoNaoConvertido(body: any, user: any) {
    return registrarBaixaCarrinho(this.prisma as any, body, user, (m) => this.logger.warn(m));
  }

  /** Desfaz a baixa — a linha volta pra fila. Baixa errada tem que ter volta. */
  async reabrirCarrinhoBaixa(chave: string) {
    return reabrirCarrinhoBaixado(this.prisma as any, chave);
  }

  /**
   * A LOJA ABRIU O WHATSAPP DA CLIENTE — marca quem está atendendo.
   *
   * Mesma função da retaguarda (`common/carrinho-abandonado`): a fila é a
   * mesma e a marca vale pra PESSOA. O nome que aparece é o de quem clicou;
   * sem nome no token, cai no da loja, que já diz mais do que "alguém".
   */
  async assumirAtendimentoCarrinho(telefone: string, user: any) {
    return assumirAtendimentoCarrinho(this.prisma as any, telefone, user, {
      padrao: user?.storeName || (user?.storeCode ? `Loja ${user.storeCode}` : 'Loja'),
      aviso: (m) => this.logger.warn(m),
    });
  }

  /** Os motivos + as baixas do período, pro modal do PDV mostrar e desfazer. */
  async listarBaixasCarrinho(since?: string) {
    return listarBaixas(this.prisma as any, since, (m) => this.logger.warn(m));
  }

  /**
   * IMPORTAR CARRINHO ABANDONADO PRO PDV (17/08).
   *
   * O PROBLEMA MEDIDO: em 17/08 foram 7 carrinhos recuperados pelo time e só
   * 2 viraram venda no sistema. Os outros 5 foram pagos por fora (PIX direto,
   * PayPal, link) e NUNCA foram registrados. Cada um desses custa: estoque que
   * não baixa (peça sai da loja e o site vende de novo), NF-e que não sai,
   * dinheiro fora do caixa e do faturamento, comissão que a vendedora não
   * recebe, e o carrinho seguindo eternamente como "abandonado" no relatório —
   * a mesma cliente contada como PERDA e como receita órfã.
   *
   * A CAUSA NÃO É DISCIPLINA, É FRICÇÃO: o PDV já aceita "PIX recebido" e
   * "Link externo". O que ninguém faz é remontar o carrinho à mão — a cliente
   * do ON-000006 tinha ONZE peças. Onze buscas depois de a venda já estar
   * fechada no WhatsApp, sete vezes por dia. Então a venda não é registrada.
   *
   * Aqui a venda nasce PRONTA: peças e cliente do carrinho já preenchidas, e
   * a vendedora só escolhe como recebeu. Um clique em vez de onze buscas.
   *
   * REUSA `addItem` de propósito (não insere PdvSaleItem cru): preço, promoção
   * automática, REF/cor/tamanho e o filtro de item sem estoque vivem lá. Item
   * inserido por fora nasceria com preço de outra régua que a do bipe.
   *
   * Item que não resolve NÃO derruba a importação — a venda abre com o que deu
   * e devolve a lista do que faltou, pra vendedora completar na mão. Falhar
   * inteiro por causa de uma REF fora do catálogo levaria ela de volta pro
   * caminho manual, que é o que este método existe pra evitar.
   */
  async importarCarrinho(input: {
    /** `Order.wcOrderId` do carrinho abandonado (o número que a tela mostra). */
    wcOrderId?: number;
    /**
     * `CheckoutRecovery.id` — o carrinho que NUNCA virou pedido (a cliente
     * digitou nome e WhatsApp na etapa 1 e saiu). Chega no lugar do
     * `wcOrderId`, nunca junto.
     *
     * ⚠️ Tem que ser o UUID. O número que a lista mostra nessas linhas é
     * sintético (970.000.000 + posição) e não existe em tabela nenhuma —
     * mandá-lo como `wcOrderId` é o que dava "Carrinho 970000006 não
     * encontrado" no botão da retaguarda.
     */
    recoveryId?: string;
    storeCode: string;
    vendedorUserId?: string;
    vendedorName?: string;
    isTraining?: boolean;
  }) {
    if (input.recoveryId) {
      return this.importarContatoCapturado({ ...input, recoveryId: input.recoveryId });
    }
    if (!input.wcOrderId) {
      throw new BadRequestException('Informe o carrinho (wcOrderId ou recoveryId).');
    }
    const carrinho: any = await (this.prisma as any).order.findFirst({
      where: { wcOrderId: Number(input.wcOrderId) },
      include: { items: true },
    });
    if (!carrinho) throw new NotFoundException(`Carrinho ${input.wcOrderId} não encontrado`);
    if (carrinho.paidAt) {
      throw new BadRequestException(
        `Este carrinho já foi PAGO (${carrinho.wcOrderNumber}) — não é abandonado. ` +
          'Importar criaria uma segunda venda da mesma peça.',
      );
    }
    /**
     * Já FECHOU no PDV: recusa. O guard normal deste caminho é o `paidAt` do
     * carrinho logo acima (o fechamento marca o `Order` como recuperado), mas
     * aquela marcação é best-effort — se ela falhar, o vínculo da venda é a
     * única coisa que impede vender a mesma peça duas vezes. Mesma régua do
     * caminho da captura, que não tem `paidAt` nenhum pra consultar.
     *
     * Venda CANCELADA fica de fora de propósito: cancelou, não vendeu — o
     * carrinho volta a ser importável.
     */
    const jaVendidaNoPdv = await (this.prisma as any).pdvSale.findFirst({
      where: { carrinhoOrderId: carrinho.id, status: { notIn: ['open', 'cancelled'] } },
      select: { id: true, storeCode: true, storeName: true, createdAt: true },
    });
    if (jaVendidaNoPdv) {
      throw new BadRequestException(
        `Este carrinho JÁ virou venda no PDV ` +
          `(${jaVendidaNoPdv.storeName || `loja ${jaVendidaNoPdv.storeCode}`}) — ` +
          'importar de novo venderia a mesma peça duas vezes.',
      );
    }
    // Já importado antes: devolve a venda existente em vez de criar outra.
    // Dois cliques no botão não podem virar duas vendas.
    const jaImportado = await (this.prisma as any).pdvSale.findFirst({
      where: { carrinhoOrderId: carrinho.id, status: 'open' },
      select: { id: true, storeCode: true },
    });
    if (jaImportado) {
      return {
        saleId: jaImportado.id,
        storeCode: jaImportado.storeCode,
        jaExistia: true,
        importados: 0,
        faltaram: [] as string[],
      };
    }

    const pecas = (carrinho.items || []).filter((it: any) => !ehItemSemEstoque(it));
    if (!pecas.length) {
      throw new BadRequestException('Carrinho sem nenhuma peça pra importar (só frete/manual).');
    }

    const sale = await this.createSale({
      storeCode: input.storeCode,
      vendedorUserId: input.vendedorUserId,
      vendedorName: input.vendedorName,
      isTraining: input.isTraining,
    });

    // Vincula o carrinho ANTES de qualquer coisa: se a importação falhar no
    // meio, a venda aberta já sabe de onde veio e não vira órfã.
    await (this.prisma as any).pdvSale.update({
      where: { id: sale.id },
      data: { carrinhoOrderId: carrinho.id },
    });

    const faltaram: string[] = [];
    let importados = 0;
    for (const it of pecas) {
      const qtd = Math.max(1, Number(it.quantity || 1));
      try {
        await this.addItem({ saleId: sale.id, skuOrEan: String(it.sku), qty: qtd });
        importados += 1;
      } catch (e: any) {
        const rotulo = [it.ref, it.cor, it.tamanho].filter(Boolean).join(' · ') || String(it.sku);
        faltaram.push(`${rotulo} (${e?.message || 'não resolveu'})`);
        this.logger.warn(
          `[importar-carrinho] ${carrinho.wcOrderNumber} → venda ${sale.id}: ` +
            `sku ${it.sku} falhou (${e?.message || e})`,
        );
      }
    }

    // Cliente do carrinho: endereço vem do shippingAddress (shape WooCommerce).
    let end: any = {};
    try { end = carrinho.shippingAddress ? JSON.parse(carrinho.shippingAddress) : {}; } catch { end = {}; }
    try {
      await this.setCustomer({
        saleId: sale.id,
        cpf: carrinho.customerCpf || undefined,
        name: carrinho.customerName || undefined,
        email: carrinho.customerEmail || undefined,
        phone: carrinho.customerPhone || undefined,
        cep: carrinho.shippingCep || end.postcode || undefined,
        endereco: end.address_1 || undefined,
        numero: end.number || undefined,
        complemento: end.address_2 || undefined,
        bairro: end.neighborhood || end.bairro || undefined,
        cidade: end.city || undefined,
        uf: end.state || undefined,
      });
    } catch (e: any) {
      // Cliente incompleto não bloqueia: a venda online exige CPF no
      // fechamento e a tela cobra ali, com o campo na frente da vendedora.
      this.logger.warn(`[importar-carrinho] venda ${sale.id}: cliente não preencheu (${e?.message || e})`);
    }

    this.logger.log(
      `[importar-carrinho] ${carrinho.wcOrderNumber} → venda ${sale.id} na loja ${input.storeCode}: ` +
        `${importados}/${pecas.length} peça(s)${faltaram.length ? `, ${faltaram.length} faltou` : ''}`,
    );

    return {
      saleId: sale.id,
      // A tela precisa do storeCode pra retomar a venda: o PDV resume pela
      // chave `lurds_pdv_sale_<storeCode>` do localStorage e não aceita id
      // por querystring. Devolver aqui evita mexer no PDV (arquivo de 10k
      // linhas) só pra abrir uma venda que já existe.
      storeCode: sale.storeCode,
      jaExistia: false,
      carrinho: carrinho.wcOrderNumber,
      importados,
      total: pecas.length,
      faltaram,
    };
  }

  /**
   * IMPORTA O CONTATO CAPTURADO NO CHECKOUT (18/08) — o carrinho que nunca
   * virou pedido.
   *
   * Mesmo destino do `importarCarrinho`: venda montada no PDV, a vendedora só
   * escolhe como recebeu. A diferença está em DUAS coisas, e as duas são o
   * motivo de este caminho existir separado:
   *
   * 1. NÃO EXISTE `Order`. A captura mora em `CheckoutRecovery` e a identidade
   *    é o UUID dela — o número da tela é sintético (ver aviso no `input`).
   *
   * 2. O ITEM NÃO TEM CÓDIGO DE PEÇA. A sacola do site carrega
   *    `productId = product.id`, que é a **REF** ("CHIC"), com cor e tamanho
   *    em campos separados. REF não bipa: o PDV, o estoque e a etiqueta falam
   *    `codigo` (REF+COR+TAMANHO). É a mesma pegadinha que fez o `#LP-000002`
   *    nascer impossível de separar em 06/08 — lá o `CarrinhoGuardService`
   *    passou a gravar o código que já tinha resolvido. Aqui a resolução é
   *    feita na hora, por `resolverCodigoDaVariacao`.
   *
   * ⚠️ NÃO reusa o `conferir()` do guard de propósito: aquele RECUSA por preço
   * defasado, estoque zerado e peça despublicada — regras de quem está
   * comprando pelo site. Aqui a cliente já fechou no WhatsApp e a vendedora
   * tem a peça na mão; recusar seria mandá-la de volta pro caminho manual, que
   * é justamente o que produz a venda por fora. O preço quem dá é o `addItem`,
   * na régua do caixa — igual ao bipe.
   */
  private async importarContatoCapturado(input: {
    recoveryId: string;
    storeCode: string;
    vendedorUserId?: string;
    vendedorName?: string;
    isTraining?: boolean;
  }) {
    const captura: any = await (this.prisma as any).checkoutRecovery.findUnique({
      where: { id: input.recoveryId },
    });
    if (!captura) throw new NotFoundException('Carrinho não encontrado');

    /**
     * JÁ IMPORTADO ANTES — e o que decide é o ESTADO da venda, não a
     * existência do vínculo.
     *
     * Dois cliques no botão não podem virar duas vendas, e diferente do
     * caminho do `Order` aqui a defesa TEM que valer pra venda finalizada: a
     * captura não tem `paidAt` pra avisar que a peça já foi vendida.
     *
     * 🚨 MAS VENDA CANCELADA NÃO VENDEU NADA (25/08). O código olhava só a
     * última venda vinculada e recusava tudo que não estivesse `open` —
     * cancelada inclusive. Resultado: a operadora importava, cancelava (peça
     * errada, cliente desistiu do tamanho, o que for) e o carrinho ficava
     * MORTO: sumia da fila do PDV (ver `listarContatosCapturados`) e, na
     * retaguarda, o botão respondia 400 "já virou venda" pra sempre. Sobrava
     * fechar por fora — o buraco que este botão existe pra tapar.
     *
     * Por isso a busca traz TODAS as vendas do carrinho, na ordem:
     *   • alguma que não é `open` nem `cancelled` (finalizada) → recusa, a
     *     peça já foi vendida de verdade;
     *   • alguma `open` → devolve ELA (é a venda montada esperando na tela);
     *   • só canceladas → importa de novo, venda nova.
     */
    const vendasDoCarrinho: any[] = await (this.prisma as any).pdvSale.findMany({
      where: { carrinhoRecoveryId: captura.id },
      orderBy: { createdAt: 'desc' },
      select: { id: true, storeCode: true, storeName: true, status: true, createdAt: true },
    });
    const jaVendida = vendasDoCarrinho.find(
      (v: any) => v.status !== 'open' && v.status !== 'cancelled',
    );
    if (jaVendida) {
      const onde = jaVendida.storeName || `loja ${jaVendida.storeCode}`;
      const quando = jaVendida.createdAt
        ? jaVendida.createdAt.toLocaleString('pt-BR', {
            timeZone: 'America/Sao_Paulo',
            day: '2-digit',
            month: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
          })
        : null;
      throw new BadRequestException(
        `Este carrinho JÁ virou venda no PDV (${onde}${quando ? `, ${quando}` : ''}) — ` +
          'importar de novo venderia a mesma peça duas vezes.',
      );
    }
    const jaAberta = vendasDoCarrinho.find((v: any) => v.status === 'open');
    if (jaAberta) {
      return {
        saleId: jaAberta.id,
        storeCode: jaAberta.storeCode,
        jaExistia: true,
        importados: 0,
        faltaram: [] as string[],
      };
    }
    if (vendasDoCarrinho.length) {
      this.logger.log(
        `[importar-carrinho] captura ${captura.id}: ${vendasDoCarrinho.length} venda(s) ` +
          'cancelada(s) antes — a peça não foi vendida, importando de novo.',
      );
    }

    const pecas: any[] = Array.isArray(captura.items) ? captura.items : [];
    if (!pecas.length) {
      throw new BadRequestException('Carrinho sem nenhuma peça pra importar.');
    }

    const sale = await this.createSale({
      storeCode: input.storeCode,
      vendedorUserId: input.vendedorUserId,
      vendedorName: input.vendedorName,
      isTraining: input.isTraining,
    });

    // Vincula ANTES de qualquer coisa: se a importação falhar no meio, a venda
    // aberta já sabe de onde veio e não vira órfã.
    await (this.prisma as any).pdvSale.update({
      where: { id: sale.id },
      data: { carrinhoRecoveryId: captura.id },
    });

    const faltaram: string[] = [];
    /**
     * 💰 A PEÇA ENTROU POR OUTRO PREÇO QUE O DA VITRINE.
     *
     * O site cobra pelas regras do SITE (`precoPromo` digitado na retaguarda,
     * na época; hoje só a campanha automática) e o PDV cobra pelas regras do CAIXA — as
     * duas réguas existem, são diferentes de propósito, e ninguém garante que
     * batem numa peça específica. Medido na cliente que motivou este fix:
     * sacola R$ 59,90, caixa R$ 79,90 na MESMA blusa.
     *
     * Não corrijo o preço aqui: preço é decisão de quem paga a conta, e
     * chumbar "vale o da sacola" no código daria desconto automático em toda
     * venda recuperada, sem ninguém decidir isso. O que o sistema DEVE fazer é
     * não deixar a vendedora descobrir sozinha — ela combinou um valor no
     * WhatsApp e vai fechar outro na tela.
     */
    const precoMudou: string[] = [];
    let importados = 0;
    for (const it of pecas) {
      const qtd = Math.max(1, Number(it.quantity || 1));
      const ref = String(it.productId ?? '').trim();
      const rotulo = [ref, it.color, it.size].filter(Boolean).join(' · ') || String(it.name || '?');
      try {
        const codigo = await this.resolverCodigoDaVariacao(ref, it.color, it.size);
        // Sem variação no espelho, tenta o `productId` cru: o dia que a sacola
        // do site passar a mandar código (a grade por cor já expõe), isto aqui
        // continua funcionando sem tocar em nada.
        const r: any = await this.addItem({ saleId: sale.id, skuOrEan: codigo || ref, qty: qtd });
        importados += 1;

        // Preço COBRADO = depois dos descontos automáticos do caixa (que é o
        // que a cliente vai pagar), não o de tabela.
        const linha = (r?.sale?.items || []).find((i: any) => i.id === r?.item?.id);
        const noSite = Number(it.unitPrice || 0);
        const noCaixa = linha
          ? Number(linha.total || 0) / Math.max(1, Number(linha.qty || 1))
          : Number(r?.item?.precoUnit || 0);
        if (noSite > 0 && Math.abs(noCaixa - noSite) >= 0.01) {
          precoMudou.push(
            `${rotulo}: site R$ ${noSite.toFixed(2)} → caixa R$ ${noCaixa.toFixed(2)}`,
          );
        }
      } catch (e: any) {
        faltaram.push(`${rotulo} (${e?.message || 'não resolveu'})`);
        this.logger.warn(
          `[importar-carrinho] captura ${captura.id} → venda ${sale.id}: ` +
            `${rotulo} falhou (${e?.message || e})`,
        );
      }
    }

    // A captura tem NOME e WHATSAPP e mais nada — não pede e-mail, CPF nem
    // endereço na etapa 1. O resto a vendedora completa no PDV: a venda online
    // exige cadastro COMPLETO no fechamento e a tela cobra ali, com o campo na
    // frente dela.
    try {
      await this.setCustomer({
        saleId: sale.id,
        name: String(captura.nome || '').trim() || undefined,
        phone: String(captura.telefone || '').trim() || undefined,
      });
    } catch (e: any) {
      this.logger.warn(`[importar-carrinho] venda ${sale.id}: cliente não preencheu (${e?.message || e})`);
    }

    this.logger.log(
      `[importar-carrinho] captura ${captura.id} (${captura.nome}) → venda ${sale.id} na loja ` +
        `${input.storeCode}: ${importados}/${pecas.length} peça(s)` +
        `${faltaram.length ? `, ${faltaram.length} faltou` : ''}` +
        `${precoMudou.length ? `, ${precoMudou.length} com preço diferente do site` : ''}`,
    );

    return {
      saleId: sale.id,
      storeCode: sale.storeCode,
      jaExistia: false,
      carrinho: String(captura.nome || '').trim() || null,
      importados,
      total: pecas.length,
      faltaram,
      precoMudou,
    };
  }

  /**
   * REF + COR + TAMANHO → `codigo` da peça, pelo espelho Wincred.
   *
   * Mesma junção e a MESMA regra de desempate do `CarrinhoGuardService`
   * (dedupe do catálogo): quando a mesma cor+tamanho existe em códigos
   * diferentes — erro de cadastro que acontece —, vale o de MAIOR estoque, e
   * no empate o código menor, pra resposta ser sempre a mesma. Somar inflaria
   * o estoque do erro; pegar qualquer um faria a mesma peça bipar diferente a
   * cada importação.
   *
   * Devolve `null` quando não acha (REF fora do catálogo, cor/tamanho que
   * sumiu) — quem chama decide, e no caso da importação a peça vai pra lista
   * de "bipe na mão" em vez de derrubar a venda inteira.
   */
  private async resolverCodigoDaVariacao(
    ref: string,
    cor?: string | null,
    tamanho?: string | null,
  ): Promise<string | null> {
    const alvo = String(ref || '').trim();
    if (!alvo) return null;
    // Cor e tamanho são comparados aqui, dos DOIS lados com a mesma régua —
    // acento cai ("MARROM"/"MARRÓM" é a mesma cor no cadastro).
    const norm = (v: any) =>
      String(v ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '') // marcas de acento soltas pelo NFD
        .trim()
        .toUpperCase();

    const linhas = await this.prisma.$queryRawUnsafe<
      Array<{ codigo: string; cor: string | null; tamanho: string | null; estoque: number }>
    >(
      `
      SELECT p.codigo                     AS codigo,
             NULLIF(TRIM(p.cor), '')      AS cor,
             NULLIF(TRIM(p.tamanho), '')  AS tamanho,
             COALESCE(e.total, 0)::int    AS estoque
        FROM wincred_produtos p
        LEFT JOIN (
          -- Sem a loja-canal, igual ao CarrinhoGuardService: é este total que
          -- desempata qual CÓDIGO a peça bipa, e o saldo de quem não cede peça
          -- não pode eleger o código errado.
          SELECT codigo, SUM(COALESCE(estoque, 0)) AS total
            FROM wincred_estoque ${SQL_SEM_LOJA_CANAL} GROUP BY codigo
        ) e ON e.codigo = p.codigo
       WHERE UPPER(TRIM(p.ref)) = $1
      `,
      // Exatamente a régua do WHERE — o SQL não tira acento nem espaço
      // interno, então normalizar a mais aqui só faria a REF deixar de casar.
      alvo.toUpperCase(),
    );
    if (!linhas.length) return null;

    const querCor = norm(cor);
    const querTam = norm(tamanho);
    const candidatas = linhas.filter(
      (l) =>
        (!querCor || norm(l.cor) === querCor) && (!querTam || norm(l.tamanho) === querTam),
    );
    if (!candidatas.length) return null;

    /**
     * 🔴 NA DÚVIDA, NÃO CHUTA.
     *
     * Sobrou mais de uma VARIAÇÃO (cor+tamanho diferentes)? Então a captura
     * não disse qual peça é — cor em branco, tamanho que não bate com o
     * cadastro — e qualquer escolha aqui seria adivinhação. Peça errada na
     * venda é estoque errado baixado, NF errada emitida e cliente recebendo
     * outro número: muito pior que a peça cair na lista de "bipe na mão",
     * onde a vendedora resolve em 5 segundos com a etiqueta na frente.
     *
     * Mais de um CÓDIGO pra MESMA variação é outra coisa — é erro de cadastro
     * duplicado, e aí vale a régua do catálogo (maior estoque, empate no
     * código menor), a mesma do `CarrinhoGuardService`.
     */
    const variacoes = new Set(candidatas.map((l) => `${norm(l.cor)}|${norm(l.tamanho)}`));
    if (variacoes.size > 1) return null;

    candidatas.sort(
      (a, b) =>
        (b.estoque || 0) - (a.estoque || 0) || String(a.codigo).localeCompare(String(b.codigo)),
    );
    return String(candidatas[0].codigo);
  }

  /**
   * Atribui ou troca a vendedora (Seller) responsável pela venda.
   * Pode ser feito a qualquer momento ANTES do finalize.
   */
  async setSeller(input: { saleId: string; sellerId: string | null }) {
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: input.saleId },
      select: { id: true, status: true },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    if (sale.status !== 'open') throw new BadRequestException('Venda já fechada');

    if (!input.sellerId) {
      return (this.prisma as any).pdvSale.update({
        where: { id: input.saleId },
        data: { sellerId: null, sellerName: null },
      });
    }
    const seller = await (this.prisma as any).seller.findUnique({
      where: { id: input.sellerId },
      select: { id: true, name: true, active: true },
    });
    if (!seller) throw new BadRequestException('Vendedora não encontrada');
    if (!seller.active) throw new BadRequestException('Vendedora inativa');
    return (this.prisma as any).pdvSale.update({
      where: { id: input.saleId },
      data: { sellerId: seller.id, sellerName: seller.name },
    });
  }

  /**
   * MASTER: cancela uma venda zumbi (finalizada SEM payment) — fluxo de
   * limpeza pos-bug. Apenas muda status pra 'cancelled' + audit log.
   *
   * NAO mexe em estoque (peca ja saiu na compra real "irma" — re-incrementar
   * causaria estoque inflado).
   * NAO mexe em payments (nao tem).
   * NAO mexe em marcado.
   *
   * Pre-requisitos validados:
   *  - venda existe
   *  - status atual = 'finalized'
   *  - payments.length === 0 (so cancela zumbi de verdade)
   *
   * Idempotente: se ja cancelada, retorna OK sem fazer nada.
   */
  async masterCancelZumbi(input: {
    saleId: string;
    motivo: string;
    userName: string;
  }) {
    const { saleId, motivo, userName } = input;
    if (!saleId) throw new BadRequestException('saleId obrigatorio');
    if (!motivo || motivo.trim().length < 3) {
      throw new BadRequestException('Informe motivo (>=3 chars)');
    }

    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: saleId },
      include: { payments: true, items: { select: { id: true, sku: true, total: true } } },
    });
    if (!sale) throw new NotFoundException('Venda nao encontrada');

    if (sale.status === 'cancelled') {
      return { ok: true, alreadyDone: true, saleId, message: 'Venda ja estava cancelada' };
    }
    if (sale.status !== 'finalized') {
      throw new BadRequestException(
        `So pode cancelar venda finalizada. Status atual: ${sale.status}. ` +
        `Pra venda aberta, use cancelar normal.`,
      );
    }
    if ((sale.payments || []).length > 0) {
      throw new BadRequestException(
        `Venda tem ${sale.payments.length} pagamento(s) registrado(s) — NAO eh zumbi. ` +
        `Cancelar afetaria a conciliacao. Operacao bloqueada por seguranca.`,
      );
    }

    await (this.prisma as any).pdvSale.update({
      where: { id: saleId },
      data: { status: 'cancelled' },
    });

    this.logger.warn(
      `[MASTER] CANCEL-ZUMBI saleId=${saleId} total=R$${sale.total} ` +
      `items=${(sale.items || []).length} motivo="${motivo}" por ${userName}`,
    );

    return {
      ok: true,
      saleId,
      totalCancelado: Number(sale.total || 0),
      qtdItens: (sale.items || []).length,
      message: 'Venda cancelada. Estoque NAO foi mexido (peca ja saiu na compra real).',
    };
  }

  /**
   * Cancela venda DUPLICADA — mesmo COM pagamento registrado.
   * Caso real: vendedora bateu venda 2x antes de imprimir cupom.
   * Diferente de zumbi: a venda tem pagamento mas é uma cópia da outra.
   * Estoque NAO é alterado (assume que só uma das vendas teve peça baixada de verdade
   * via NF emitida; ou se ambas baixaram, isso vira tarefa de reconciliação manual).
   */
  /**
   * ESTORNO COMPLETO de venda finalizada — usado pelo botão "ESTORNAR"
   * da tela /retaguarda/faturamento (drill-down).
   *
   * Diferente do masterCancelDuplicada: este AQUI tenta REVERTER tudo:
   *   1. Cancela NFC-e na SEFAZ se autorizada (chama nfce.cancel)
   *   2. Devolve o estoque no FLOW (increaseStockAsync — mesmo caminho da
   *      devolução normal; o Wincred morreu em 27/08)
   *   3. Marca cashback ganho como REVOGADO (cliente perde o cashback gerado)
   *   4. Marca a sale como cancelled
   *   5. Logger detalhado pra auditoria
   *
   * Cada passo é tentado independentemente — se um falhar, os outros seguem.
   * Retorna relatório do que funcionou e do que precisa ação manual.
   *
   * Requer:
   *   - senha master (validada no controller via validateMinLevel)
   *   - motivo (>= 5 chars)
   *
   * Atenção: NÃO consegue estornar pagamento de cartão fisicamente. Vendedora
   * precisa fazer estorno manual na maquininha. O relatório avisa.
   */
  async masterEstornarVenda(input: {
    saleId: string;
    motivo: string;
    userName: string;
  }) {
    const { saleId, motivo, userName } = input;
    if (!saleId) throw new BadRequestException('saleId obrigatório');
    if (!motivo || motivo.trim().length < 5) {
      throw new BadRequestException('Informe motivo (≥5 chars)');
    }

    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: saleId },
      include: {
        payments: true,
        items: true,
      },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');

    if (sale.status === 'cancelled') {
      return {
        ok: true,
        alreadyDone: true,
        saleId,
        message: 'Venda já estava cancelada',
        passos: [],
      };
    }

    if (sale.status !== 'finalized') {
      throw new BadRequestException(`Venda no status ${sale.status} — só pode estornar finalizada`);
    }

    const passos: Array<{
      passo: string;
      status: 'ok' | 'falhou' | 'pulado' | 'atencao';
      detalhe: string;
    }> = [];

    /* ─── PASSO 1: Cancelar NFC-e na SEFAZ se autorizada ─── */
    if (sale.nfceStatus === 'authorized' && !sale.nfceCanceladaEm) {
      try {
        const r = await this.nfce.cancel(saleId, `Estorno: ${motivo}`.slice(0, 250));
        if (r?.success) {
          passos.push({
            passo: 'NFC-e SEFAZ',
            status: 'ok',
            detalhe: `Cancelada. Protocolo cancelamento: ${r.nProtCancelamento || '—'}`,
          });
        } else {
          passos.push({
            passo: 'NFC-e SEFAZ',
            status: 'falhou',
            detalhe: r?.motivo || r?.error || 'SEFAZ rejeitou cancelamento. Verifique janela 30min.',
          });
        }
      } catch (e: any) {
        passos.push({
          passo: 'NFC-e SEFAZ',
          status: 'falhou',
          detalhe: `Erro ao cancelar: ${e?.message || String(e)}`,
        });
      }
    } else if (sale.nfceCanceladaEm) {
      passos.push({ passo: 'NFC-e SEFAZ', status: 'pulado', detalhe: 'Já cancelada antes' });
    } else {
      passos.push({ passo: 'NFC-e SEFAZ', status: 'pulado', detalhe: 'NFC-e não foi autorizada (skip)' });
    }

    /* ─── PASSO 2: Réplica Wincred — aposentada ─── */
    // O UPDATE na `caixa` do MySQL falhava SEMPRE (Wincred morreu em 27/08) e
    // o passo gritava "Marque manual no Wincred!" — falso alarme em cima de um
    // sistema que ninguém mais abre. Os relatórios de faturamento saem do Flow
    // (giga_caixa_mov é alimentada pelo próprio Flow), e o cancelamento aqui
    // já tira a venda deles. Nada a fazer, nada a gritar.
    passos.push({
      passo: 'Venda Wincred',
      status: 'pulado',
      detalhe: 'Réplica Wincred aposentada — relatórios saem do Flow',
    });

    /* ─── PASSO 2b: Devolver estoque no FLOW ─── */
    // O caminho antigo chamava `gravarVendaPdv` com qty NEGATIVA — escrita no
    // MySQL do Wincred (morto em 27/08) — e nem conferia o retorno {ok:false}:
    // carimbava "devolvido(s) ao estoque" com o estoque parado. Agora o
    // estorno usa o MESMO caminho da devolução normal (returns.service →
    // erp.increaseStockAsync, que aplica o delta em wincred_estoque/
    // giga_estoque — o Flow é a fonte desde 14/07), item a item, conferindo o
    // retorno DE VERDADE: item sem `applied` é falha, não sucesso.
    if (sale.stockDecreasedAt && !sale.isTraining) {
      const falhas: string[] = [];
      let devolvidas = 0;
      for (const it of sale.items) {
        const sku = String(it.sku || it.ean || '').trim();
        const qty = Math.abs(Number(it.qty) || 1);
        if (!sku) {
          falhas.push(`item sem SKU (${String(it.descricao || '?')})`);
          continue;
        }
        try {
          const r = await this.erp.increaseStockAsync([
            { sku, qty, storeCode: sale.storeCode },
          ]);
          const aplicado = r?.success && Array.isArray(r.applied) && r.applied.length > 0;
          if (aplicado) devolvidas += qty;
          else falhas.push(`${sku}: ${r?.error || 'delta não aplicado no espelho de estoque'}`);
        } catch (e: any) {
          falhas.push(`${sku}: ${e?.message || String(e)}`);
        }
      }
      if (falhas.length === 0) {
        passos.push({
          passo: 'Estoque (Flow)',
          status: 'ok',
          detalhe: `${devolvidas} peça(s) devolvida(s) ao estoque`,
        });
      } else {
        passos.push({
          passo: 'Estoque (Flow)',
          status: 'falhou',
          detalhe:
            `${devolvidas} peça(s) devolvida(s), falhou em: ${falhas.join('; ')}`.slice(0, 500),
        });
      }
    } else {
      passos.push({
        passo: 'Estoque (Flow)',
        status: 'pulado',
        detalhe: sale.isTraining ? 'Modo treinamento' : 'Estoque não foi baixado',
      });
    }

    /* ─── PASSO 3: Revogar cashback ganho ─── */
    /**
     * CASHBACK — a venda cancelada desfaz os DOIS lados.
     *
     * ⚠️ HISTÓRIA, porque o passo já errou feio duas vezes e a segunda versão
     * ficou certa pelo motivo errado.
     *
     * Versão 1 (até 10/08/2026) calculava `total × 10%` e tirava do saldo do
     * APP — ledger que venda de PDV nunca creditou. Cliente que ganhou R$ 20
     * de boas-vindas e teve uma venda de loja cancelada perdia os R$ 20, sem
     * log e sem extrato.
     *
     * Versão 2 procurava o crédito por `pdvSaleId` no extrato do app. Parou
     * de confiscar, mas passou a responder "esta venda não gerou cashback" em
     * 100% dos casos — porque o crédito da venda nunca esteve ali.
     *
     * Agora lê o ledger que de fato recebe o crédito da venda
     * (`cashback_creditos`, chave = CPF) e desfaz as duas pontas:
     *
     *   · o que a venda GANHOU some (e vira saldo negativo se já foi gasto —
     *     senão comprar-ganhar-gastar-cancelar seria dinheiro de graça);
     *   · o que a venda USOU de saldo VOLTA pro mesmo crédito, com a validade
     *     original. Crédito novo daria sobrevida a saldo vencido.
     *
     * Best-effort como todo o resto do estorno: falha aqui vira passo
     * "falhou" na tela, nunca exceção que trava o cancelamento.
     */
    if (sale.customerCpf && !sale.isTraining) {
      try {
        const [revogado, devolvido] = await Promise.all([
          this.cashback.cancelarCreditoDeVenda(sale.id, 'estorno master'),
          this.cashback.estornarUso(sale.id, 'estorno master'),
        ]);
        const partes: string[] = [];
        if (revogado?.cancelado) partes.push(`R$ ${revogado.cancelado.toFixed(2)} de crédito revogado`);
        if (devolvido?.devolvido) partes.push(`R$ ${devolvido.devolvido.toFixed(2)} devolvido ao saldo da cliente`);
        passos.push({
          passo: 'Cashback cliente',
          status: 'ok',
          detalhe: partes.length ? partes.join(' · ') : 'Esta venda não ganhou nem usou cashback',
        });
      } catch (e: any) {
        passos.push({
          passo: 'Cashback cliente',
          status: 'falhou',
          detalhe: `Erro: ${e?.message || String(e)}`,
        });
      }
    } else {
      passos.push({ passo: 'Cashback cliente', status: 'pulado', detalhe: 'Venda sem CPF' });
    }

    /* ─── PASSO 4: Aviso sobre pagamentos cartão ─── */
    const temCartao = (sale.payments || []).some((p: any) =>
      ['credito', 'debito', 'cartao'].includes(String(p.method || '').toLowerCase()),
    );
    if (temCartao) {
      passos.push({
        passo: 'Pagamento cartão',
        status: 'atencao',
        detalhe: '⚠️ Estorno do cartão é MANUAL na maquininha (Stone/PagBank). Faça lá pessoalmente.',
      });
    }

    /* ─── PASSO 5: Marca a sale como cancelada ─── */
    await (this.prisma as any).pdvSale.update({
      where: { id: saleId },
      data: {
        status: 'cancelled',
        cancelledAt: new Date(),
        cancelReason: `[ESTORNO MASTER] ${motivo} — por ${userName}`,
      } as any,
    });
    passos.push({ passo: 'Status venda', status: 'ok', detalhe: 'Marcada como cancelled' });

    /* ─── Log final ─── */
    this.logger.warn(
      `[MASTER ESTORNO] saleId=${saleId} loja=${sale.storeCode} total=R$${sale.total} ` +
      `cliente=${sale.customerCpf || 'avulso'} motivo="${motivo}" por ${userName} ` +
      `— passos: ${passos.map(p => `${p.passo}:${p.status}`).join(' | ')}`,
    );

    return {
      ok: true,
      saleId,
      totalEstornado: Number(sale.total || 0),
      passos,
      message: `Estorno concluído. ${passos.filter(p => p.status === 'falhou').length} falha(s). Veja os passos abaixo.`,
      precisaAcaoManual: passos.some(p => p.status === 'falhou' || p.status === 'atencao'),
    };
  }

  async masterCancelDuplicada(input: {
    saleId: string;
    motivo: string;
    userName: string;
  }) {
    const { saleId, motivo, userName } = input;
    if (!saleId) throw new BadRequestException('saleId obrigatorio');
    if (!motivo || motivo.trim().length < 3) {
      throw new BadRequestException('Informe motivo (>=3 chars)');
    }

    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: saleId },
      include: { payments: true, items: { select: { id: true, sku: true, total: true } } },
    });
    if (!sale) throw new NotFoundException('Venda nao encontrada');

    if (sale.status === 'cancelled') {
      return { ok: true, alreadyDone: true, saleId, message: 'Venda ja estava cancelada' };
    }

    // Bloqueia se venda já tem NFC-e emitida (precisa cancelar cupom fiscal antes via SEFAZ)
    if (sale.nfceStatus === 'autorizada' && !sale.nfceCanceladaEm) {
      throw new BadRequestException(
        'Venda tem NFC-e autorizada. Cancela o cupom fiscal primeiro (SEFAZ) e depois exclui.',
      );
    }

    await (this.prisma as any).pdvSale.update({
      where: { id: saleId },
      data: {
        status: 'cancelled',
        cancelledAt: new Date(),
        cancelReason: `[DUPLICADA] ${motivo} — por ${userName}`,
      } as any,
    });

    this.logger.warn(
      `[MASTER] CANCEL-DUPLICADA saleId=${saleId} total=R$${sale.total} ` +
      `payments=${(sale.payments || []).length} items=${(sale.items || []).length} motivo="${motivo}" por ${userName}`,
    );

    return {
      ok: true,
      saleId,
      totalCancelado: Number(sale.total || 0),
      qtdPagamentos: (sale.payments || []).length,
      qtdItens: (sale.items || []).length,
      message: 'Venda duplicada cancelada. NFC-e nao foi afetada — verifica no caixa se precisa estornar o pagamento manualmente.',
    };
  }

  /**
   * Lê venda + itens + pagamentos parciais (com totais sempre atualizados).
   */
  async getSale(id: string) {
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id },
      include: {
        items: { orderBy: { createdAt: 'asc' } },
        payments: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    return sale;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // SPLIT PAYMENT — múltiplas formas por venda
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Soma o valor já pago (todos os pagamentos parciais).
   * PUBLIC (jun/2026): controller usa pra calcular residual do crediário.
   */
  async sumPaidValue(saleId: string, excludeMethods: string[] = []): Promise<number> {
    const where: any = { saleId };
    if (excludeMethods.length > 0) {
      where.method = { notIn: excludeMethods };
    }
    const payments = await (this.prisma as any).pdvSalePayment.findMany({
      where,
      select: { valor: true },
    });
    return (payments as any[]).reduce((s, p) => s + (p.valor || 0), 0);
  }

  /**
   * Adiciona um pagamento parcial à venda.
   * Pode ser um único pagamento (R$ 153,10 dinheiro) ou parte de split
   * (R$ 100 dinheiro + R$ 53,10 PIX em 2 chamadas).
   */
  async addPayment(input: {
    saleId: string;
    method: string;
    valor: number;
    details?: any;
  }) {
    if (!input.method) throw new BadRequestException('method obrigatório');
    if (!input.valor || input.valor <= 0) throw new BadRequestException('valor deve ser > 0');

    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: input.saleId },
      select: {
        id: true, status: true, total: true, storeCode: true,
        // Cadastro da cliente INTEIRO: a venda online exige tudo (guarda de
        // 'venda_online' logo abaixo). Com o select curto os outros campos
        // vinham `undefined` e passariam na régua como se estivessem lá.
        customerCpf: true, customerName: true, customerEmail: true, customerPhone: true,
        customerCep: true, customerEndereco: true, customerNumero: true,
        customerBairro: true, customerCidade: true, customerUf: true,
        // COMO A PEÇA SAI — a régua lê daqui pra saber se cobra endereço:
        // RETIRADA em loja fecha sem CEP (18/08). Faltando no select, vinha
        // `undefined` e a venda de retirada era barrada por falta de um
        // endereço que ela não precisa ter.
        entregaTipo: true,
      },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    if (sale.status !== 'open') {
      // ── CORRIDA COM O RECONCILIADOR DE PIX (caso Itanhaém, 10/08) ──
      // O `PixPagbankReconcileService` (cron de 30s, rede de segurança de
      // 07/08) vê o PagBank pago, registra o pagamento e chama o finalize
      // sozinho. Quando ele chega ANTES da vendedora clicar em confirmar, o
      // clique dela caía aqui e levava "Venda já fechada": ela via erro de
      // venda não concluída — com o dinheiro na conta e a venda fechada
      // certinho no banco — e a saída óbvia era bipar tudo de novo, o que
      // baixa estoque em dobro e duplica o caixa do dia.
      //
      // Só devolve OK quando o pagamento é COMPROVADAMENTE o mesmo que já
      // está na venda (ver `acharPagamentoEquivalente`) e a venda está
      // `finalized`. Pagamento novo em venda fechada e venda cancelada
      // continuam sendo erro de verdade.
      const equivalente =
        sale.status === 'finalized'
          ? await this.acharPagamentoEquivalente(sale.id, input)
          : null;
      if (equivalente) {
        this.logger.warn(
          `[pdv] addPayment em venda já finalizada ${sale.id} ` +
            `(${input.method} R$${Number(input.valor || 0).toFixed(2)}) — pagamento ` +
            `${equivalente.id} já estava registrado (provável reconciliador de PIX). ` +
            `Devolvendo OK idempotente.`,
        );
        return { ...equivalente, alreadyFinalized: true };
      }
      throw new BadRequestException('Venda já fechada');
    }

    // Crediário precisa de cliente
    if (input.method === 'crediario' && !sale.customerCpf) {
      throw new BadRequestException('Crediário exige CPF do cliente');
    }

    // CONVÊNIO (sindicato): só na loja conveniada, associado ativo e dentro do
    // limite do ciclo. Lança com a mensagem do limite se estourar.
    if (input.method === 'convenio') {
      const det = input.details || {};
      if (!det.convenioId || (!det.membroId && !det.membroNome)) {
        throw new BadRequestException('Convênio: informe o associado');
      }
      // Sem membroId = associado digitado no caixa (não tem lista — a
      // conferência do limite é online no sindicato). Cria/acha pelo nome.
      if (!det.membroId) {
        const membro = await this.convenios.obterOuCriarMembro(
          String(det.convenioId),
          String(det.membroNome),
          det.membroMatricula ? String(det.membroMatricula) : null,
        );
        det.membroId = membro.id;
        det.membroNome = membro.nome;
        input.details = det;
      }
      await this.convenios.validarCompra({
        convenioId: String(det.convenioId),
        membroId: String(det.membroId),
        storeCode: String(sale.storeCode || ''),
        valorCents: Math.round(Number(input.valor) * 100),
      });
    }

    // VENDA ONLINE — pagamento já recebido por fora (PIX direto / link externo).
    // NFC-e NÃO é emitida automaticamente (venda online geralmente não pede
    // nota).
    //
    // CADASTRO COMPLETO OBRIGATÓRIO (dono 18/08): nome e sobrenome, CPF
    // válido, WhatsApp, e-mail e endereço inteiro. A régua antiga era só
    // "tem CPF?" e deixava fechar com o resto vazio — o estrago aparecia
    // longe do caixa: etiqueta saindo "Cliente" (ON-000009), pedido sem CEP
    // que nem vira Order (cai no fluxo legado, sem card e sem etiqueta) e
    // cliente que ninguém consegue avisar.
    //
    // EXCEÇÃO: RETIRADA EM LOJA não pede endereço (dono 18/08). A peça não
    // viaja — a cliente busca no balcão — e cobrar CEP de quem vai buscar é
    // pedir dado que ela não quer dar. Quem decide é o `entregaTipo` da
    // venda, que a tela grava ANTES de gerar a cobrança; contato (nome, CPF,
    // WhatsApp, e-mail) continua obrigatório em qualquer modalidade.
    //
    // Aqui é o ÚLTIMO portão: a tela barra ANTES de gerar PIX/link, então
    // nenhuma cobrança sai sem os dados — ninguém fica com dinheiro na conta
    // e a venda travada aqui.
    if (input.method === 'venda_online') {
      const faltando = faltandoDadosClienteOnline(sale);
      if (faltando.length) {
        /**
         * ⚠️ DINHEIRO QUE JÁ ENTROU NUNCA É BARRADO AQUI.
         *
         * O `PagarmeLinkReconcileService` (cron de 30s, 17/08) fecha a venda
         * do link pago chamando este addPayment com `venda_online`. Se a
         * guarda derrubasse esse caminho, a venda paga ficaria aberta pra
         * sempre — que é EXATAMENTE o furo que aquele cron foi feito pra
         * tapar (caso Sandra Micheli: peça não sai, sem NF-e, fora do caixa
         * e cliente que pagou sem receber nada).
         *
         * Então: se existe pagamento PAGO no gateway lastreando este
         * registro, fecha e AVISA no log. Vale pras vendas que nasceram
         * antes desta regra e pro cadastro que envelheceu torto — a trava de
         * verdade está antes da cobrança (o PDV não gera PIX/link sem os
         * dados).
         */
        const gateway = await this.pagamentoJaPagoNoGateway(input.details);
        if (!gateway) {
          throw new BadRequestException(
            `Venda online exige o cadastro completo da cliente — falta: ${faltando.join(', ')}. ` +
              'Abra o cadastro da cliente (F6) e complete antes de fechar.',
          );
        }
        this.logger.warn(
          `[pdv] venda ${sale.id} fechando com CADASTRO INCOMPLETO (falta: ${faltando.join(', ')}) — ` +
            `${gateway} já está PAGO, barrar aqui deixaria dinheiro na conta com venda aberta. ` +
            'Sem endereço/CPF o pedido online NÃO vira Order (sem card e sem etiqueta): conferir o cadastro.',
        );
      }
    }

    // VALE-TROCA: valida o código antes de aceitar como pagamento.
    // Confere existe, não usado, não vencido e tem saldo >= valor.
    if (input.method === 'vale_troca') {
      const code = String(input.details?.creditoCode || '').trim().toUpperCase();
      if (!code) throw new BadRequestException('Código TROCA-XXXXX obrigatório');
      let ret = await (this.prisma as any).pdvReturn.findUnique({
        where: { creditoCode: code },
      });
      /**
       * VALE DO SITE (item 85) — o crédito nascido numa troca do e-commerce.
       *
       * Ele NÃO mora em `pdv_returns`: mora em `site_cupons`, criado quando a
       * conferência da troca aprova. A política sempre disse "vale no site ou
       * em qualquer loja física" e a loja respondia "vale não encontrado".
       *
       * Resolvido pro MESMO formato de `pdvReturn` de propósito: assim todas as
       * guardas que já existem — treino, usado, anulado, validade, saldo e o
       * anti-uso-duplo entre PDVs — continuam valendo sem serem reescritas.
       * Regra nova em caminho de dinheiro é regra nova pra dar errado.
       *
       * ⚠️ NÃO criar um `pdvReturn` espelho pro vale do site: comissão e DRE
       * leem essa tabela, e o vale viraria devolução de loja nos dois.
       */
      if (!ret) ret = await this.resolverValeDoSite(code, input.saleId);
      if (!ret) throw new BadRequestException(`Vale-troca ${code} não encontrado`);
      // GUARD TREINO: vale gerado em devolução de TREINAMENTO não vale
      // dinheiro — bloqueia uso em venda real (em venda de treino, passa).
      if (ret.isTraining) {
        const saleVale = await (this.prisma as any).pdvSale.findUnique({
          where: { id: input.saleId },
          select: { isTraining: true },
        });
        if (!saleVale?.isTraining) {
          throw new BadRequestException(
            `Vale-troca ${code} foi gerado em MODO TREINAMENTO — não vale como pagamento real.`,
          );
        }
      }
      if (ret.status === 'used') {
        throw new BadRequestException(
          `Vale-troca ${code} já foi usado em ${ret.creditoUsadoAt ? new Date(ret.creditoUsadoAt).toLocaleString('pt-BR') : 'data desconhecida'}`,
        );
      }
      // Vale anulado (ex: residual cujo vale original voltou num cancelamento)
      // não pode ser reusado — senão vira duplo crédito.
      if (ret.status === 'cancelled' || ret.status === 'anulado') {
        throw new BadRequestException(
          `Vale-troca ${code} foi anulado e não vale mais como pagamento.`,
        );
      }
      if (ret.creditoValidade && new Date(ret.creditoValidade).getTime() < Date.now()) {
        throw new BadRequestException(
          `Vale-troca ${code} venceu em ${new Date(ret.creditoValidade).toLocaleDateString('pt-BR')}`,
        );
      }
      const valorVale = Number(ret.valorTotal) || 0;
      if (input.valor > valorVale + 0.01) {
        throw new BadRequestException(
          `Vale-troca ${code} tem saldo R$ ${valorVale.toFixed(2)}, não dá pra cobrir R$ ${input.valor.toFixed(2)}`,
        );
      }
      // GUARD ANTI-USO-DUPLO: vale-troca é cupom de uso ÚNICO.
      // Busca QUALQUER pdvSalePayment com esse código em vendas ATIVAS
      // (open ou finalized). Se já aplicado em OUTRA venda → bloqueia.
      // (Status do pdvReturn só vira used no finalize; entre addPayment e
      // finalize, o code fica amarrado no payment.details — essa busca cobre
      // esse intervalo crítico onde 2 PDVs poderiam usar o mesmo vale.)
      // PERF: filtra no BANCO por `details contains code` (details é String/Text
      // com JSON serializado — o código TROCA-XXXXX aparece literal no texto).
      // Antes carregava a tabela INTEIRA de payments vale_troca e filtrava em JS.
      // mode insensitive garante superset do filtro JS (que faz toUpperCase).
      // A validação JS abaixo continua como confirmação (parse + compare exato).
      const outrasOcorrencias = await (this.prisma as any).pdvSalePayment.findMany({
        where: {
          method: 'vale_troca',
          details: { contains: code, mode: 'insensitive' },
        },
        select: { id: true, saleId: true, details: true, sale: { select: { status: true } } },
      });
      for (const p of outrasOcorrencias as any[]) {
        let codeDet = '';
        try {
          const det = typeof p.details === 'string' ? JSON.parse(p.details) : p.details;
          codeDet = String(det?.creditoCode || '').trim().toUpperCase();
        } catch { continue; }
        if (codeDet !== code) continue;
        // Mesmo código encontrado
        if (p.saleId !== input.saleId) {
          const outroStatus = p.sale?.status;
          // Venda cancelada → libera (vale ficou solto, pode reusar)
          if (outroStatus === 'cancelled') continue;
          throw new BadRequestException(
            `Vale-troca ${code} já foi aplicado em outra venda (status: ${outroStatus || 'desconhecido'}). ` +
              `Cupom de uso único — não pode ser duplicado.`,
          );
        }
        // Mesma venda → não pode 2x
        throw new BadRequestException(`Vale-troca ${code} já foi adicionado nessa venda`);
      }
    }

    /**
     * CASHBACK — o resgate na loja física.
     *
     * Entra como PAGAMENTO porque é assim que a vendedora pensa ("abate R$ 30
     * do cashback dela"), mas na NFC-e vira DESCONTO, não tPag: a cliente não
     * entregou dinheiro nenhum, e tributar o valor cheio cobraria ICMS sobre
     * um valor que não foi pago. Mesma régua do vale-troca, pelo mesmo motivo
     * (ver o bloco do vNF em `nfce.service.ts`).
     *
     * A régua toda é do servidor. A tela mostra o permitido, mas quem decide é
     * `quantoPodeUsar`: programa ligado, saldo liberado (fora da carência e
     * dentro da validade), mínimo e teto de % da compra. O saldo pode ter
     * mudado entre a tela e o clique — dois PDVs, a live, o site.
     *
     * UMA LINHA POR VENDA. Não é limitação, é o que torna o desfazer simples:
     * remover o pagamento devolve exatamente o que foi consumido.
     */
    if (input.method === 'cashback') {
      if (!sale.customerCpf) {
        throw new BadRequestException('Cashback exige o CPF da cliente — identifique antes.');
      }
      const jaTem = await (this.prisma as any).pdvSalePayment.findFirst({
        where: { saleId: input.saleId, method: 'cashback' },
        select: { id: true },
      });
      if (jaTem) {
        throw new BadRequestException(
          'Esta venda já tem cashback aplicado. Remova o pagamento antes de aplicar outro valor.',
        );
      }
      const pode = await this.cashback.quantoPodeUsar(sale.customerCpf, Number(sale.total) || 0);
      if (!pode.ativo) throw new BadRequestException('Programa de cashback está desligado.');
      if (pode.permitido <= 0) {
        throw new BadRequestException(
          pode.motivo || 'A cliente não tem saldo de cashback disponível.',
        );
      }
      if (Number(input.valor) > pode.permitido + 0.001) {
        throw new BadRequestException(
          `Cashback: no máximo R$ ${pode.permitido.toFixed(2)} nesta compra` +
            (pode.motivo ? ` (${pode.motivo})` : '') + '.',
        );
      }
    }

    // Não deixa pagar mais que o total
    const jaPago = await this.sumPaidValue(input.saleId);
    // CENTAVO (10/08 — Campinas): o total da venda podia carregar FRAÇÃO de
    // centavo (soma de itens/descontos sem arredondar), o front cobra o
    // restante JÁ arredondado (`Math.round((total - jaPago) * 100) / 100`) e
    // aqui a comparação era feita no valor cru → 1134,15 > 1134,1485 travava a
    // venda com a mensagem absurda "Valor R$1134,15 maior que o restante
    // R$1134,15" (os dois lados imprimem com toFixed(2)).
    // Agora o restante é comparado em CENTAVOS, igual ao front e ao guard do
    // finalize (que já tolera 0,01).
    const restante = Math.round((sale.total - jaPago) * 100) / 100;
    let valor = Math.round(input.valor * 100) / 100;
    let details = input.details;
    if (valor > restante + 0.001) {
      // VENDA ONLINE (29/07): o modal pode estar com estado velho — pagamento
      // já registrado no servidor + frete aplicado depois → o front manda o
      // TOTAL de novo e a loja travava com 400 "maior que o restante".
      // venda_online é REGISTRO (a cobrança real já aconteceu fora): ajusta
      // pro que falta; se não falta nada, devolve o último pagamento
      // (idempotente) pra não travar o FINALIZAR.
      if (input.method === 'venda_online') {
        if (restante < 0.01) {
          const existente = await (this.prisma as any).pdvSalePayment.findFirst({
            where: { saleId: input.saleId },
            orderBy: { createdAt: 'desc' },
          });
          if (existente) return existente;
          throw new BadRequestException(
            `Venda já está paga (restante R$${restante.toFixed(2)})`,
          );
        }
        details = { ...(details || {}), ajustadoDe: valor };
        valor = Math.round(restante * 100) / 100;
        this.logger.warn(
          `[pdv] venda_online ajustado ${Number(details.ajustadoDe).toFixed(2)} → ${valor.toFixed(2)} (restante) na venda ${input.saleId}`,
        );
      } else {
        throw new BadRequestException(
          `Valor R$${valor.toFixed(2)} maior que o restante R$${restante.toFixed(2)}`,
        );
      }
    }

    /**
     * O SALDO SAI AQUI, não antes.
     *
     * `valor` já passou pelo teto do restante da venda logo acima — consumir
     * antes disso tiraria do saldo da cliente um pedaço que a venda nem iria
     * cobrar. E o pagamento é gravado com o que o ledger REALMENTE entregou:
     * entre a tela e este ponto o saldo pode ter caído (outro PDV, o site, a
     * live), e uma linha de R$ 30 lastreada por R$ 22 de crédito seria caixa
     * furado — a venda fecharia com R$ 8 que ninguém pagou.
     */
    if (input.method === 'cashback') {
      const r = await this.cashback.usar({
        cpf: String(sale.customerCpf),
        saleId: input.saleId,
        storeCode: sale.storeCode,
        valor,
      });
      if (!r.usado || r.usado <= 0) {
        throw new BadRequestException(
          r.erro
            ? `Não deu pra usar o cashback: ${r.erro}`
            : 'O saldo de cashback da cliente acabou de mudar. Consulte de novo.',
        );
      }
      if (r.usado < valor - 0.001) {
        this.logger.warn(
          `[pdv] cashback pedido R$ ${valor.toFixed(2)} mas o saldo só cobriu ` +
            `R$ ${r.usado.toFixed(2)} (venda ${input.saleId}) — pagamento gravado pelo consumido`,
        );
      }
      valor = Math.round(r.usado * 100) / 100;
      details = { ...(details || {}), cashbackUsado: valor, cpf: sale.customerCpf };
    }

    let payment;
    try {
      payment = await (this.prisma as any).pdvSalePayment.create({
        data: {
          saleId: input.saleId,
          method: input.method,
          valor,
          details: details ? JSON.stringify(details) : null,
        },
      });
    } catch (e: any) {
      // O saldo de cashback já saiu do ledger logo acima. Sem esta devolução
      // a cliente perderia o crédito e não haveria linha nenhuma apontando
      // pra ele — dinheiro sumindo sem rastro é o pior desfecho possível.
      if (input.method === 'cashback') {
        await this.cashback.estornarUso(input.saleId, 'pagamento não gravou');
        this.logger.error(
          `[pdv] cashback consumido mas o pagamento não gravou na venda ${input.saleId} — saldo devolvido: ${e?.message}`,
        );
      }
      throw e;
    }

    return payment;
  }

  /**
   * Ids de transação de gateway dentro de um `details` de pagamento.
   * `details` vive no banco como String (JSON serializado) e chega da tela
   * como objeto — aceita os dois.
   */
  private idsDeTransacao(details: any): string[] {
    let det = details;
    if (typeof det === 'string') {
      try {
        det = JSON.parse(det);
      } catch {
        return [];
      }
    }
    if (!det || typeof det !== 'object') return [];
    return [det.pixTxid, det.pagbankOrderId, det.pagarmeOrderId, det.creditoCode]
      .map((v) => (v == null ? '' : String(v).trim()))
      .filter(Boolean);
  }

  /**
   * VALE DO SITE → formato de `pdvReturn` (item 85).
   *
   * O vale de uma troca do e-commerce vive em `site_cupons` (`origem: 'troca'`,
   * `tipo: 'fixed'`, uso único). Aqui ele é traduzido pro shape que o PDV já
   * sabe validar, pra reaproveitar TODAS as guardas existentes em vez de
   * escrever regra nova no caminho do dinheiro.
   *
   * O que muda em relação ao vale da loja:
   *
   * · **É NOMINAL.** O código sai por WhatsApp e um print encaminhado bastaria
   *   pra outra pessoa gastar o crédito da cliente. Então a venda precisa
   *   estar no CPF do dono do vale — sem CPF na venda, não passa. É a mesma
   *   regra que o checkout do site aplica (ver `CupomService.aplicar`), e é
   *   por isso que o erro diz o que fazer: identificar a cliente na venda.
   * · **Nunca é de treino**: nasce de troca real de pedido real.
   *
   * Devolve `null` quando o código não é vale de site — quem chamou decide se
   * isso vira "não encontrado".
   */
  private async resolverValeDoSite(code: string, saleId: string): Promise<any | null> {
    let cupom: any = null;
    try {
      cupom = await (this.prisma as any).siteCupom.findUnique({ where: { code } });
    } catch (e: any) {
      // Tabela ausente (deploy antigo) não pode derrubar o pagamento — o vale
      // da LOJA continua funcionando pelo caminho de sempre.
      this.logger.warn(`[pdv] site_cupons indisponível ao resolver ${code}: ${e?.message || e}`);
      return null;
    }
    if (!cupom || cupom.origem !== 'troca') return null;

    const venda = await (this.prisma as any).pdvSale.findUnique({
      where: { id: saleId },
      select: { customerCpf: true, customerName: true, storeCode: true, storeName: true },
    });
    const cpfVale = String(cupom.cpf || '').replace(/\D/g, '');
    if (cpfVale) {
      const cpfVenda = String(venda?.customerCpf || '').replace(/\D/g, '');
      if (!cpfVenda) {
        throw new BadRequestException(
          `Vale ${code} é nominal (troca do site). Identifique a cliente na venda pelo CPF pra usar.`,
        );
      }
      if (cpfVenda !== cpfVale) {
        throw new BadRequestException(
          `Vale ${code} está no CPF de outra cliente (final ${cpfVale.slice(-4)}). Não dá pra usar nesta venda.`,
        );
      }
    }

    // `usos >= usoMaximo` é o "já gastou" — o mesmo contador que o checkout do
    // site incrementa (`CupomService.registrarUso`). É ele que impede gastar no
    // site e na loja com o mesmo código.
    const usos = Number(cupom.usos) || 0;
    const maximo = cupom.usoMaximo == null ? null : Number(cupom.usoMaximo);
    const esgotado = maximo != null && usos >= maximo;

    return {
      // Marca de origem: o finalize e o cancelamento precisam saber que este
      // vale não está em `pdv_returns`.
      __site: true,
      id: cupom.code,
      creditoCode: cupom.code,
      valorTotal: Number(cupom.valor) || 0,
      creditoValidade: cupom.fimEm || null,
      status: !cupom.ativo ? 'cancelled' : esgotado ? 'used' : 'completed',
      creditoUsadoAt: cupom.usadoAt || null,
      creditoUsadoEm: cupom.usadoPdvSaleId || null,
      isTraining: false,
      customerCpf: cpfVale || null,
      customerName: venda?.customerName || null,
      storeCode: venda?.storeCode || null,
      storeName: venda?.storeName || null,
      originalSaleNumber: null,
    };
  }

  /**
   * Acha na venda um pagamento equivalente ao que está chegando.
   *
   * Existe SÓ pro retorno idempotente do `addPayment` em venda já finalizada
   * (corrida com o reconciliador de PIX) — nunca cria nem altera nada. Ordem
   * de confiança:
   *   1. mesmo id de transação do gateway (pixTxid / pagbankOrderId /
   *      pagarmeOrderId / código do vale) — prova de que é o MESMO pagamento;
   *   2. mesmo método e mesmo valor (tolerância de 1 centavo) — cobre o PIX
   *      externo e o caso do `details` divergir entre a tela e o cron (o cron
   *      grava `pixTxid` + `reconciliadoPeloCron`, a tela grava a chave e o
   *      provider).
   *
   * O critério 2 é seguro aqui porque a venda já está fechada: no pior caso
   * a tela recebe "esse pagamento já está registrado" — que é a verdade, já
   * que o total da venda fechada bate com a soma dos pagamentos dela.
   */
  private async acharPagamentoEquivalente(
    saleId: string,
    input: { method: string; valor: number; details?: any },
  ): Promise<any | null> {
    const existentes = await (this.prisma as any).pdvSalePayment.findMany({
      where: { saleId },
      orderBy: { createdAt: 'asc' },
    });
    if (!(existentes as any[]).length) return null;

    const idsDoInput = this.idsDeTransacao(input.details);
    if (idsDoInput.length) {
      const porTxid = (existentes as any[]).find((p: any) =>
        this.idsDeTransacao(p.details).some((id) => idsDoInput.includes(id)),
      );
      if (porTxid) return porTxid;
    }

    const metodo = String(input.method || '').toLowerCase();
    return (
      (existentes as any[]).find(
        (p: any) =>
          String(p.method || '').toLowerCase() === metodo &&
          Math.abs(Number(p.valor || 0) - Number(input.valor || 0)) < 0.01,
      ) || null
    );
  }

  /**
   * AJUSTE DE PAGAMENTO — só admin/supervisor.
   * Permite trocar forma, valor, bandeira de um pagamento (incluindo de venda
   * já FINALIZADA). Toda alteração é auditada em PdvPaymentAudit.
   */
  async updatePayment(input: {
    saleId: string;
    paymentId: string;
    method?: string;
    valor?: number;
    details?: any;
    reason: string;
    changedByUserId?: string;
    changedByUserName?: string;
    changedByRole?: string;
  }) {
    if (!input.reason || input.reason.trim().length < 3) {
      throw new BadRequestException('Razão obrigatória (mínimo 3 caracteres)');
    }
    const payment = await (this.prisma as any).pdvSalePayment.findUnique({
      where: { id: input.paymentId },
    });
    if (!payment || payment.saleId !== input.saleId) {
      throw new NotFoundException('Pagamento não encontrado nessa venda');
    }
    // NÃO bloqueia por status — supervisor pode ajustar venda finalizada.

    const newMethod = input.method ?? payment.method;
    const newValor = input.valor !== undefined
      ? Math.round(input.valor * 100) / 100
      : payment.valor;
    const newDetailsJson = input.details !== undefined
      ? JSON.stringify(input.details)
      : payment.details;

    if (newValor <= 0) {
      throw new BadRequestException('Valor deve ser > 0');
    }

    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: input.saleId },
      select: { total: true },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    const allPayments = await (this.prisma as any).pdvSalePayment.findMany({
      where: { saleId: input.saleId },
    });
    const somaOutros = (allPayments as any[])
      .filter((p) => p.id !== input.paymentId)
      .reduce((s, p) => s + (Number(p.valor) || 0), 0);
    if (somaOutros + newValor > sale.total + 0.01) {
      throw new BadRequestException(
        `Soma dos pagamentos R$${(somaOutros + newValor).toFixed(2)} ultrapassa total R$${sale.total.toFixed(2)}`,
      );
    }

    await (this.prisma as any).pdvPaymentAudit.create({
      data: {
        paymentId: input.paymentId,
        saleId: input.saleId,
        oldMethod: payment.method,
        oldValor: payment.valor,
        oldDetails: payment.details,
        newMethod,
        newValor,
        newDetails: newDetailsJson,
        changedByUserId: input.changedByUserId ?? null,
        changedByUserName: input.changedByUserName ?? null,
        changedByRole: input.changedByRole ?? null,
        reason: input.reason.trim().slice(0, 500),
      },
    });

    const updated = await (this.prisma as any).pdvSalePayment.update({
      where: { id: input.paymentId },
      data: {
        method: newMethod,
        valor: newValor,
        details: newDetailsJson,
      },
    });

    this.logger.warn(
      `[pdv] PAGAMENTO AJUSTADO sale=${input.saleId} payment=${input.paymentId} ` +
      `${payment.method}/${payment.valor} → ${newMethod}/${newValor} ` +
      `por ${input.changedByUserName || input.changedByRole || '?'} · razão: ${input.reason}`,
    );

    return updated;
  }

  async getPaymentAudits(input: { saleId: string; paymentId?: string }) {
    const where: any = { saleId: input.saleId };
    if (input.paymentId) where.paymentId = input.paymentId;
    return (this.prisma as any).pdvPaymentAudit.findMany({
      where,
      orderBy: { changedAt: 'desc' },
    });
  }

  async removePayment(input: { saleId: string; paymentId: string }) {
    const payment = await (this.prisma as any).pdvSalePayment.findUnique({
      where: { id: input.paymentId },
    });
    if (!payment || payment.saleId !== input.saleId) {
      throw new NotFoundException('Pagamento não encontrado nessa venda');
    }
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: input.saleId },
      select: { status: true },
    });
    if (sale?.status !== 'open') throw new BadRequestException('Venda já fechada');
    await (this.prisma as any).pdvSalePayment.delete({ where: { id: input.paymentId } });
    /**
     * CASHBACK volta pro saldo da cliente.
     *
     * Tirar a linha sem devolver o crédito faria a vendedora "consertar" a
     * venda e a cliente sair com menos cashback do que entrou — o jeito mais
     * silencioso de perder saldo. `estornarUso` devolve ao MESMO crédito
     * (validade original) e é idempotente.
     */
    if (String(payment.method || '').toLowerCase() === 'cashback') {
      await this.cashback.estornarUso(input.saleId, 'pagamento removido');
    }
    // PERF: venda completa no retorno — evita o GET extra do PDV (ver addItem).
    return { ok: true, sale: await this.getSale(input.saleId) };
  }

  /**
   * Lista vendas da loja (default últimas 20 do dia).
   */
  async listSales(input: { storeCode: string; status?: string; limit?: number }) {
    const where: any = { storeCode: input.storeCode };
    if (input.status) where.status = input.status;
    return (this.prisma as any).pdvSale.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: input.limit || 20,
      select: {
        id: true,
        storeCode: true,
        status: true,
        total: true,
        paymentMethod: true,
        customerName: true,
        customerCpf: true,
        sellerName: true,
        vendedorName: true,
        nfceStatus: true,
        nfceNumber: true,
        createdAt: true,
        finalizedAt: true,
        // Contagem de items + payments — usado pelo frontend pra distinguir
        // vendas com peca bipada (= Pausadas REAIS) de fantasmas vazias
        // (= vendedora abriu PDV mas nao bipou nada).
        _count: { select: { items: true, payments: true } },
      },
    });
  }

  /**
   * Lista NFC-es emitidas com filtros + agregados.
   * Usado pela tela /minha-loja/pdv/notas.
   */
  async listNfces(input: {
    storeCode?: string;
    storeCodes?: string[]; // restringe a um CONJUNTO de lojas (ex: franquias)
    startDate?: string;
    endDate?: string;
    status?: string;
    q?: string;
    limit?: number;
  }): Promise<any> {
    const limit = Math.min(500, Math.max(10, input.limit || 100));

    // Default: hoje (no fuso BR — servidor roda em UTC).
    let dateStart: Date = startOfDayBR();
    let dateEnd: Date = startOfNextDayBR();
    if (input.startDate) {
      dateStart = startOfDayBRFromYmd(input.startDate);
    }
    if (input.endDate) {
      dateEnd = endOfDayBRFromYmd(input.endDate);
    }

    const where: any = {
      nfceStatus: { not: null },
      finalizedAt: { gte: dateStart, lte: dateEnd },
    };
    // Conjunto de lojas (franquias) tem prioridade; senão filtra por 1 loja.
    if (input.storeCodes && input.storeCodes.length > 0) {
      where.storeCode = { in: input.storeCodes };
    } else if (input.storeCode) {
      where.storeCode = input.storeCode;
    }
    if (input.status && input.status !== 'all') {
      where.nfceStatus = input.status;
    }
    if (input.q) {
      const q = String(input.q).trim();
      where.OR = [
        { nfceNumber: { contains: q } },
        { customerCpf: { contains: q } },
        { customerName: { contains: q, mode: 'insensitive' } },
      ];
    }

    const rows = await (this.prisma as any).pdvSale.findMany({
      where,
      orderBy: { nfceAutorizadaEm: 'desc' },
      take: limit,
      select: {
        id: true,
        storeCode: true,
        storeName: true,
        total: true,
        paymentMethod: true,
        customerName: true,
        customerCpf: true,
        nfceStatus: true,
        nfceNumber: true,
        nfceSerie: true,
        nfceChave: true,
        nfceProtocolo: true,
        nfceAutorizadaEm: true,
        nfceCanceladaEm: true,
        nfceCancelamentoMotivo: true,
        finalizedAt: true,
        createdAt: true,
      },
    });

    // Calcula podeCancelar (autorizada + dentro de 30min)
    const now = Date.now();
    const enriched = rows.map((r: any) => {
      const autEm = r.nfceAutorizadaEm ? new Date(r.nfceAutorizadaEm).getTime() : 0;
      const minutosDesde = autEm ? (now - autEm) / 60000 : 999;
      const podeCancelar =
        r.nfceStatus === 'authorized' && !r.nfceCanceladaEm && minutosDesde <= 30;
      return {
        ...r,
        podeCancelar,
        minutosRestantes: podeCancelar ? Math.max(0, Math.floor(30 - minutosDesde)) : 0,
      };
    });

    const summary = {
      totalNotas: enriched.length,
      totalValor: enriched.reduce((s: number, r: any) =>
        s + (r.nfceStatus === 'authorized' ? Number(r.total) : 0), 0),
      autorizadas: enriched.filter((r: any) => r.nfceStatus === 'authorized').length,
      canceladas: enriched.filter((r: any) => r.nfceStatus === 'cancelled' || r.nfceCanceladaEm).length,
      rejeitadas: enriched.filter((r: any) => r.nfceStatus === 'rejected' || r.nfceStatus === 'error').length,
      porLoja: [] as Array<{ storeCode: string; storeName: string | null; count: number; total: number }>,
    };

    const lojaMap = new Map<string, { storeCode: string; storeName: string | null; count: number; total: number }>();
    for (const r of enriched) {
      const key = r.storeCode || '?';
      const cur = lojaMap.get(key) || { storeCode: key, storeName: r.storeName, count: 0, total: 0 };
      cur.count += 1;
      if (r.nfceStatus === 'authorized') cur.total += Number(r.total) || 0;
      lojaMap.set(key, cur);
    }
    summary.porLoja = Array.from(lojaMap.values()).sort((a, b) => b.total - a.total);

    return { rows: enriched, summary };
  }

  /**
   * Estatísticas do dia da loja: vendas finalizadas hoje, total vendido,
   * ticket médio. Usa data local (Brasília).
   */
  async statsToday(storeCode: string): Promise<{
    count: number;
    total: number;
    ticketMedio: number;
  }> {
    if (!storeCode) return { count: 0, total: 0, ticketMedio: 0 };
    // Início do dia em Brasília (UTC-3) como instante UTC pra query.
    // (O cálculo manual com now.getDate() usava a DATA em UTC → depois das 21h
    // pulava pro dia seguinte. startOfDayBR resolve no fuso BR.)
    const inicioUtc = startOfDayBR();

    try {
      const sales = await (this.prisma as any).pdvSale.findMany({
        where: {
          storeCode,
          status: 'finalized',
          finalizedAt: { gte: inicioUtc },
        },
        select: { total: true },
      });
      const count = sales.length;
      const total = sales.reduce(
        (s: number, x: any) => s + Number(x.total || 0),
        0,
      );
      const ticketMedio = count > 0 ? total / count : 0;
      return { count, total, ticketMedio };
    } catch (e: any) {
      this.logger.warn(`[statsToday] falhou: ${e?.message}`);
      return { count: 0, total: 0, ticketMedio: 0 };
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  // ITENS DO CARRINHO
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Adiciona item bipado: busca info no Giga, cria snapshot, recalcula totais.
   *
   * Se já existir o mesmo SKU no carrinho, INCREMENTA qty em vez de duplicar
   * linha (UX melhor pro PDV).
   */
  async addItem(input: { saleId: string; skuOrEan: string; qty?: number }) {
    // ── INSTRUMENTAÇÃO (02/07) — mede cada etapa do bipe pra atacar o
    // pedaço certo da latência (bipe estava ~0,6s ponta a ponta). Uma linha
    // de log por bipe: [bipe-timing] sku total=Xms · lookup=… reload=…
    const t0 = Date.now();
    const marks: string[] = [];
    let tStep = Date.now();
    const mark = (label: string) => {
      marks.push(`${label}=${Date.now() - tStep}`);
      tStep = Date.now();
    };

    // PERF: lookup da venda e do produto em PARALELO. O produto vem do
    // catálogo Postgres (WincredCatalogService) — caminho ÚNICO desde o
    // enterro do Wincred (27/08): não existe mais fallback pro MySQL.
    // (activePromotion já vem aqui pra applyAutoDiscounts não re-buscar.)
    const [sale, info] = await Promise.all([
      (this.prisma as any).pdvSale.findUnique({
        where: { id: input.saleId },
        select: { id: true, status: true, activePromotion: true },
      }),
      this.catalog.getPdvProductInfo(input.skuOrEan),
    ]);
    mark('lookup');
    if (!sale) throw new NotFoundException('Venda não encontrada');
    if (sale.status !== 'open')
      throw new BadRequestException(`Venda não está aberta (status=${sale.status})`);

    // A mensagem não cita mais o Giga: o MySQL morreu em 27/08 e mandar a
    // vendedora procurar lá só gera chamado. O catálogo é o Postgres do Flow.
    if (!info) throw new NotFoundException(`Produto "${input.skuOrEan}" não encontrado no catálogo`);
    if (info.preco <= 0)
      throw new BadRequestException(`Produto ${info.sku} sem preço cadastrado no catálogo`);

    const qty = Math.max(1, Math.min(99, input.qty || 1));

    // Procura item existente do mesmo SKU (precisa do sku RESOLVIDO pelo
    // lookup — o código bipado pode vir com padding/EAN — então roda depois).
    const existing = await (this.prisma as any).pdvSaleItem.findFirst({
      where: { saleId: sale.id, sku: info.sku },
    });
    mark('find');

    let item;
    if (existing) {
      const newQty = existing.qty + qty;
      item = await (this.prisma as any).pdvSaleItem.update({
        where: { id: existing.id },
        data: {
          qty: newQty,
          total: info.preco * newQty - (existing.desconto || 0),
        },
      });
    } else {
      item = await (this.prisma as any).pdvSaleItem.create({
        data: {
          saleId: sale.id,
          sku: info.sku,
          ean: info.ean,
          ref: info.ref,
          cor: info.cor,
          tamanho: info.tamanho,
          descricao: info.descricao,
          ncm: info.ncm,
          cfop: info.cfop,
          dataCadastro: info.dataCadastro,
          qty,
          precoUnit: info.preco,
          // DE cortado + "você economizou" na linha (26/08) — ver schema.
          precoDeCents:
            (info as any).precoDe != null && (info as any).precoDe > info.preco
              ? Math.round((info as any).precoDe * 100)
              : null,
          desconto: 0,
          total: info.preco * qty,
          // Congela o CUSTO do produto no ato da venda — base do CMV da DRE.
          // Sem isso a margem de um mês já fechado mudava quando o custo do
          // produto era reajustado no cadastro.
          custoUnitCents:
            info.custo != null && Number.isFinite(info.custo) && info.custo > 0
              ? Math.round(info.custo * 100)
              : null,
        },
      });
    }
    mark('write');

    await this.applyAutoDiscounts(sale.id, (sale as any).activePromotion);
    mark('promo');
    await this.recalcTotals(sale.id);
    mark('totals');
    // PERF: devolve a venda COMPLETA junto — o frontend não precisa fazer um
    // segundo GET /pdv/sales/:id (eliminava ida-e-volta inteira a cada bipe).
    const freshSale = await this.getSale(sale.id);
    mark('reload');

    this.logger.log(
      `[bipe-timing] ${info.sku} total=${Date.now() - t0}ms · ${marks.join(' ')}${existing ? ' (incremento)' : ''}`,
    );

    /**
     * PROMOÇÃO DE/POR NO BIPE (dono, 26/08): a peça tem preço "DE" registrado
     * → o front mostra "cliente economiza R$ X" pra vendedora FALAR. Só
     * exibição: o item foi gravado pelo `vendaUn` de sempre.
     */
    const precoDe = (info as any).precoDe as number | null | undefined;
    const promoDePor =
      precoDe != null && precoDe > info.preco
        ? {
            de: precoDe,
            por: info.preco,
            economia: Math.round((precoDe - info.preco) * 100) / 100,
          }
        : null;

    return { ok: true, item, sale: freshSale, promoDePor };
  }

  /**
   * Linha MANUAL na venda — descrição e valor livres, sem peça do catálogo.
   *
   * ⚠️ Até 21/10/2026 isto tinha rota própria (`POST /pdv/sales/:id/items/manual`)
   * e a vendedora chegava nela digitando "0" no bipe — a "função zero", que
   * deixava lançar qualquer coisa com qualquer valor. O dono mandou RETIRAR:
   * a rota e o modal saíram, e o método ficou PRIVADO, só pro vale presente
   * (`venderValePresente`), que precisa de uma linha no cupom sem baixar
   * estoque. Não exponha de novo.
   *
   * Característica:
   *   - SKU gerado: "MANUAL-{epoch}" pra cada item (sempre nova linha, não merge)
   *   - precoUnit = valor · descricao = livre · qty = livre
   *   - Não cai em applyAutoDiscounts (item solto, não tem campanha)
   */
  private async addManualItem(input: {
    saleId: string;
    descricao: string;
    valor: number;
    qty?: number;
  }) {
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: input.saleId },
      select: { id: true, status: true },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    if (sale.status !== 'open')
      throw new BadRequestException(`Venda não está aberta (status=${sale.status})`);

    const descricao = String(input.descricao || '').trim().slice(0, 80);
    if (descricao.length < 2)
      throw new BadRequestException('Descrição obrigatória (mínimo 2 caracteres)');
    const valor = Number(input.valor);
    // Aceita valor NEGATIVO (ex: TROCA DEFEITO -R$ 39,90). Bloqueia só zero.
    if (!Number.isFinite(valor) || valor === 0)
      throw new BadRequestException('Valor deve ser diferente de zero (pode ser negativo pra descontos)');
    const qty = Math.max(1, Math.min(99, Math.floor(input.qty || 1)));
    const sku = `MANUAL-${Date.now()}`;

    const item = await (this.prisma as any).pdvSaleItem.create({
      data: {
        saleId: sale.id,
        sku,
        ean: null,
        ref: 'MANUAL',
        cor: null,
        tamanho: null,
        descricao,
        ncm: null,
        cfop: null,
        dataCadastro: null,
        qty,
        precoUnit: valor,
        desconto: 0,
        total: valor * qty,
        promoTag: 'MANUAL', // tag pra não cair no applyAutoDiscounts
      },
    });

    await this.recalcTotals(sale.id);
    return { ok: true, item };
  }

  /**
   * FRETE À PARTE da venda online (dono 23/07): linha própria na venda —
   * soma no total a cobrar, entra no caixa como receita da loja, aparece
   * destacada no cupom/relatórios. ref='FRETE' garante:
   *   - NÃO baixa estoque (isStockEligibleItem)
   *   - FORA da base de comissão (Folha RH + fechamento abatem, igual vale)
   * Chamar de novo ATUALIZA o valor; valor 0 REMOVE a linha.
   */
  async setFrete(saleId: string, valorRaw: number) {
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: saleId },
      select: { id: true, status: true },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    if (sale.status !== 'open')
      throw new BadRequestException(`Venda não está aberta (status=${sale.status})`);

    const valor = Math.round((Number(valorRaw) || 0) * 100) / 100;
    if (valor < 0) throw new BadRequestException('Frete não pode ser negativo');

    const existente = await (this.prisma as any).pdvSaleItem.findFirst({
      where: { saleId, ref: 'FRETE' },
      select: { id: true },
    });

    if (valor === 0) {
      if (existente) await (this.prisma as any).pdvSaleItem.delete({ where: { id: existente.id } });
    } else if (existente) {
      await (this.prisma as any).pdvSaleItem.update({
        where: { id: existente.id },
        data: { precoUnit: valor, total: valor, qty: 1 },
      });
    } else {
      await (this.prisma as any).pdvSaleItem.create({
        data: {
          saleId,
          sku: 'FRETE',
          ean: null,
          ref: 'FRETE',
          cor: null,
          tamanho: null,
          // Sem travessao U+2014: derrubava a NFC-e com 225 (TString da
          // SEFAZ so aceita ate U+00FF) e o Giga e latin1.
          descricao: 'FRETE - ENVIO',
          ncm: null,
          cfop: null,
          dataCadastro: null,
          qty: 1,
          precoUnit: valor,
          desconto: 0,
          total: valor,
          promoTag: 'FRETE',
        },
      });
    }

    await this.recalcTotals(saleId);
    const fresh = await (this.prisma as any).pdvSale.findUnique({
      where: { id: saleId },
      select: { total: true },
    });
    return { ok: true, freteReais: valor, total: Number(fresh?.total) || 0 };
  }

  /** Formas de entrega da venda online — o que a retaguarda sabe despachar. */
  static readonly ENTREGA_TIPOS = ['sedex', 'pac', 'motoboy', 'retirada'] as const;

  /**
   * FORMA DE ENTREGA da venda online (14/08). Fica na venda (não na linha de
   * frete) porque RETIRADA EM LOJA costuma ter frete 0 — e sem linha de frete
   * não haveria onde guardar.
   *
   * O pedido online lê daqui: vira o `shippingMethod` do Order (SEDEX/PAC/
   * MOTOBOY) e, no caso de retirada, marca `isPickup` na loja de retirada.
   * Antes disso todo pedido online nascia "Correios R$ 0,00" e a matriz não
   * tinha como saber se emitia etiqueta, chamava motoboy ou segurava pra
   * retirada.
   *
   * LOJA QUE ATENDE (17/08): `entregaStoreCode` diz qual loja resolve a
   * entrega — pra RETIRADA é onde a cliente busca, pra MOTOBOY é quem sai de
   * moto. Null = a própria loja vendedora. Caso ON-000006: a loja-canal 13
   * (carrinho abandonado) vendeu 11 peças pra cliente de São José dos Campos
   * que queria retirar lá — e o botão só sabia gravar "retira NA LOJA 13",
   * que não tem balcão. A matriz teve que rotear na mão e o card em SJC nem
   * sabia que era retirada (ia oferecer "Gerar envio Correios"). Motoboy
   * entra na mesma regra pelo mesmo motivo: a 13 não tem moto — quem tem é
   * a loja na cidade da cliente, e é a vendedora quem sabe qual.
   */
  async setEntrega(
    saleId: string,
    tipoRaw: string,
    entregaStoreCodeRaw?: string | null,
    pecasNaMaoRaw?: boolean | null,
  ) {
    const tipo = String(tipoRaw || '').trim().toLowerCase();
    if (!(PdvService.ENTREGA_TIPOS as readonly string[]).includes(tipo)) {
      throw new BadRequestException(
        `Forma de entrega inválida (use ${PdvService.ENTREGA_TIPOS.join(', ')})`,
      );
    }
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: saleId },
      select: { id: true, status: true, storeCode: true },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    if (sale.status !== 'open')
      throw new BadRequestException(`Venda não está aberta (status=${sale.status})`);

    const entregaStoreCode = await this.resolverLojaQueAtende(tipo, sale.storeCode, entregaStoreCodeRaw);

    // Sem trava de estoque aqui (26/08). A escolha de QUEM ENTREGA vem depois
    // de a tela mostrar o que cada loja tem (`lojasParaEntrega`), e a loja
    // escolhida junta por transferência o que não tiver — inclusive quando
    // ela é a própria vendedora. Ver `PedidoOnlineService.coberturaPorLoja`.

    // A PEÇA JÁ ESTÁ NA MÃO? Só faz sentido no motoboy que sai da PRÓPRIA
    // loja: em qualquer outro arranjo (SEDEX/PAC/retirada, ou outra loja
    // mandando a moto) a resposta seria sobre uma arara que não é a de quem
    // está no caixa. Fora desses casos grava null — quem decide volta a ser
    // o estoque.
    //
    // LOJA-CANAL NUNCA (13/SITE): ela não tem arara, balcão nem moto — um
    // "sim" ali fecharia o pedido numa loja sem peça nenhuma e baixaria
    // estoque fantasma. Ver `common/loja-canal.ts`.
    const pecasNaMao =
      tipo === 'motoboy' &&
      !entregaStoreCode &&
      !ehLojaCanal(sale.storeCode) &&
      typeof pecasNaMaoRaw === 'boolean'
        ? pecasNaMaoRaw
        : null;

    await (this.prisma as any).pdvSale.update({
      where: { id: saleId },
      data: { entregaTipo: tipo, entregaStoreCode, entregaPecasNaMao: pecasNaMao },
    });
    return { ok: true, entregaTipo: tipo, entregaStoreCode, entregaPecasNaMao: pecasNaMao };
  }

  /**
   * Loja que atende, válida, ou null. Só faz sentido com retirada/motoboy —
   * SEDEX/PAC zeram o campo (trocar de retirada pra SEDEX não pode deixar
   * uma loja fantasma na venda). Loja igual à vendedora também vira null:
   * "atende aqui" é o padrão e não precisa de código.
   */
  private async resolverLojaQueAtende(
    tipo: string,
    lojaVendedora: string,
    raw?: string | null,
  ): Promise<string | null> {
    if (tipo !== 'retirada' && tipo !== 'motoboy') return null;
    const code = String(raw ?? '').trim();
    if (!code || code === lojaVendedora) return null;
    const store = await this.prisma.store.findUnique({
      where: { code },
      select: { code: true, active: true },
    });
    if (!store) throw new BadRequestException(`Loja ${code} não existe`);
    if (!store.active) throw new BadRequestException(`Loja ${code} está inativa`);
    return store.code;
  }

  /**
   * QUEM PODE ENTREGAR — o que cada loja tem das peças desta venda, pra tela
   * escolher a loja do motoboy/retirada sabendo o que está escolhendo.
   * Substituiu a Regra A do motoboy (que recusava em vez de informar) —
   * ver `PedidoOnlineService.coberturaPorLoja`.
   */
  lojasParaEntrega(saleId: string) {
    return this.pedidoOnline.coberturaPorLoja(saleId);
  }

  /**
   * VALE PRESENTE — vende um vale dentro da venda aberta do PDV.
   *
   * Como funciona (tudo em trilho existente, zero fluxo novo):
   *   - Entra na venda como item MANUAL ("VALE PRESENTE VP-XXXX-XXXX") →
   *     o caixa grava no Wincred normal e o estoque NÃO baixa (filtro MANUAL).
   *     O código sai impresso no cupom.
   *   - Cria o crédito no MESMO trilho do vale-troca (PdvReturn com
   *     source='vale_presente'), status 'pending' até a venda FINALIZAR —
   *     venda cancelada nunca ativa o código.
   *   - Resgate: mesma tela/endpoints do vale-troca (checkCredit/useCredit
   *     aceitam o código VP-). Uso parcial = "dividir vale residual" que já existe.
   *   - Validade: 12 meses. Treino: vale nasce isTraining e nunca ativa.
   */
  async addGiftVoucher(input: {
    saleId: string;
    valor: number;
    compradorNome?: string;
    presenteadoNome?: string;
  }) {
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: input.saleId },
      select: { id: true, status: true, storeCode: true, storeName: true, isTraining: true },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    if (sale.status !== 'open')
      throw new BadRequestException(`Venda não está aberta (status=${sale.status})`);

    const valor = Math.round((Number(input.valor) || 0) * 100) / 100;
    if (!Number.isFinite(valor) || valor < 1 || valor > 5000)
      throw new BadRequestException('Valor do vale: entre R$ 1,00 e R$ 5.000,00');

    // Código curto sem caracteres ambíguos (sem 0/O/1/I/L)
    const gen = () => {
      const A = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
      let s = '';
      for (let i = 0; i < 8; i++) s += A[Math.floor(Math.random() * A.length)];
      return `VP-${s.slice(0, 4)}-${s.slice(4)}`;
    };
    let code = gen();
    for (let i = 0; i < 5; i++) {
      const clash = await (this.prisma as any).pdvReturn.findUnique({
        where: { creditoCode: code },
        select: { id: true },
      });
      if (!clash) break;
      code = gen();
    }
    const validade = new Date();
    validade.setMonth(validade.getMonth() + 12);

    const comprador = String(input.compradorNome || '').trim().slice(0, 80);
    const presenteado = String(input.presenteadoNome || '').trim().slice(0, 80);
    await (this.prisma as any).pdvReturn.create({
      data: {
        source: 'vale_presente',
        modo: 'credito',
        status: 'pending', // ativa na finalização da venda
        originalSaleId: sale.id,
        storeCode: sale.storeCode,
        storeName: sale.storeName || sale.storeCode,
        valorTotal: valor,
        creditoCode: code,
        creditoValidade: validade,
        customerName: presenteado || comprador || null,
        motivo:
          `VALE PRESENTE` +
          (comprador ? ` — comprado por ${comprador}` : '') +
          (presenteado ? ` para ${presenteado}` : '') +
          ` · válido até ${validade.toLocaleDateString('pt-BR')}`,
        isTraining: !!sale.isTraining,
      },
    });

    // Item manual na venda: cupom imprime o código, caixa grava, estoque não baixa
    const r = await this.addManualItem({
      saleId: sale.id,
      descricao: `VALE PRESENTE ${code}`,
      valor,
      qty: 1,
    });
    this.logger.log(
      `[pdv] Vale presente ${code} (R$ ${valor.toFixed(2)}) criado na venda ${sale.id} — ativa na finalização`,
    );
    return { ...r, voucher: { code, valor, validade: validade.toISOString() } };
  }

  /**
   * RECALCULAR PREÇOS — reconsulta o preço ATUAL de cada item (mesmo preço do
   * bipe, via catálogo/espelho, que já reflete a promoção vigente) e atualiza
   * precoUnit/total. Motivo: itens puxados de MARCADO vêm com o preço CONGELADO
   * na marcação (original), não o da promoção. Itens sem SKU resolvível
   * (avulsos/manuais) são preservados. Mantém o desconto manual do item.
   */
  async recalcularPrecos(input: { saleId: string }): Promise<{
    atualizados: number;
    itens: Array<{ itemId: string; sku: string; descricao: string; antes: number; depois: number }>;
    sale: any;
  }> {
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: input.saleId },
      include: { items: true },
    });
    if (!sale) throw new BadRequestException('Venda não encontrada');
    if (sale.status !== 'open') throw new BadRequestException('Só dá pra recalcular uma venda aberta');

    const itens: Array<{ itemId: string; sku: string; descricao: string; antes: number; depois: number }> = [];
    for (const it of sale.items as any[]) {
      const sku = String(it.sku || '').trim();
      // Sem código real (avulso/manual/placeholder) → mantém o preço digitado.
      if (!sku || sku.startsWith('MARCADO-')) continue;
      let info: any = null;
      try { info = await this.catalog.getPdvProductInfo(sku); } catch { /* mantém */ }
      const novo = info && Number(info.preco) > 0 ? Math.round(Number(info.preco) * 100) / 100 : null;
      if (novo == null) continue;                       // não resolveu preço → mantém
      const antes = Math.round((Number(it.precoUnit) || 0) * 100) / 100;
      if (novo === antes) continue;                     // já está no preço atual
      const desconto = Number(it.desconto) || 0;
      const qty = Number(it.qty) || 1;
      await (this.prisma as any).pdvSaleItem.update({
        where: { id: it.id },
        data: {
          precoUnit: novo,
          total: Math.max(0, Math.round((novo * qty - desconto) * 100) / 100),
        },
      });
      itens.push({ itemId: it.id, sku, descricao: String(it.descricao || ''), antes, depois: novo });
    }
    // A campanha da venda (hoje a por termo) recalcula em cima do preço NOVO:
    // o desconto automático é % do preço, e ficaria com o valor do preço
    // antigo se só o `precoUnit` mudasse. Manual e marcado com desconto seguem
    // intocados (a trava é a mesma do bipe).
    await this.applyAutoDiscounts(input.saleId);
    await this.recalcTotals(input.saleId);
    this.logger.log(`[pdv] recalcularPrecos venda ${input.saleId}: ${itens.length} item(ns) atualizado(s)`);
    // PERF: venda completa no retorno — evita o GET extra do PDV (ver addItem).
    return { atualizados: itens.length, itens, sale: await this.getSale(input.saleId) };
  }

  async updateItem(input: { saleId: string; itemId: string; qty?: number; desconto?: number; password?: string; motivo?: string; excludePromo?: boolean; forcePromo?: boolean }) {
    const item = await (this.prisma as any).pdvSaleItem.findUnique({
      where: { id: input.itemId },
    });
    if (!item || item.saleId !== input.saleId)
      throw new NotFoundException('Item não encontrado nessa venda');

    // Bloqueia edição de item em venda já fechada (mesmo guard de setSaleDiscount).
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: input.saleId },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    if (sale.status !== 'open') throw new BadRequestException('Venda já fechada');

    const newQty = input.qty != null ? Math.max(1, Math.min(99, input.qty)) : item.qty;

    // EXCLUSÃO DA PROMOÇÃO POR ITEM (pedido da loja): peça que NÃO participa da
    // campanha. excludePromo=true → zera o desconto e TRAVA como 'SEM_PROMO', que
    // o applyAutoDiscounts preserva (não re-aplica a campanha). É REMOVER desconto,
    // então é permitido MESMO com campanha ativa e NÃO exige senha. excludePromo
    // =false → re-inclui na promoção (volta ao automático, tag null).
    const excluindoPromo = input.excludePromo === true;
    const reincluindoPromo = input.excludePromo === false;
    // PÔR NA PROMOÇÃO SÓ NESTA LINHA (⬆️, dono 15/09/2026): na campanha por
    // termo a linha que a régua deixou fora — por qualquer motivo — ganha o %
    // da campanha; a peça não muda no cadastro nem em outra venda. Quem aplica
    // é o applyAutoDiscounts. (Até 15/09 o botão só punha a peça BÁSICA nos 50%.)
    const forcandoPromo = input.forcePromo === true;
    const desforcandoPromo = input.forcePromo === false;
    if (forcandoPromo) {
      // Só peça de catálogo entra: item digitado à mão, frete, desconto manual
      // (dado com senha) e marcado já têm o preço deles — a campanha por cima
      // trocaria esse preço sem ninguém ver.
      // MARCADO fica fora mesmo sem desconto: trocar a etiqueta 'MARCADO' faz
      // a baixa de estoque da venda contar de novo uma peça que já saiu do
      // estoque na marcação (`isStockEligibleItem`). O caminho automático tem
      // esse mesmo risco (medido em 15/09, pendência registrada) — este clique
      // não abre mais uma porta pra ele.
      const semCatalogo = String(item.sku || '').startsWith('MANUAL-') || item.ref === 'MANUAL' || item.ref === 'FRETE';
      const comPrecoProprio = item.promoTag === 'MANUAL' || item.promoTag === 'FRETE' || item.promoTag === 'MARCADO';
      if (semCatalogo || comPrecoProprio) {
        throw new BadRequestException(
          'Este item já tem um preço próprio (desconto manual, marcado ou frete) — ele não entra na campanha por cima.',
        );
      }
    }

    const newDesconto = excluindoPromo
      ? 0
      : forcandoPromo || desforcandoPromo
      ? (item.desconto || 0) // o applyAutoDiscounts recalcula
      : input.desconto != null ? Math.max(0, input.desconto) : (item.desconto || 0);
    const bruto = item.precoUnit * newQty;
    if (newDesconto > bruto) {
      throw new BadRequestException(`Desconto (${newDesconto.toFixed(2)}) maior que o total do item (${bruto.toFixed(2)})`);
    }

    // Desconto MANUAL (>0) — só conta como manual se NÃO está excluindo/reincluindo
    // a promoção. marca 'MANUAL' pra applyAutoDiscounts não sobrescrever.
    const isManualDiscount =
      !excluindoPromo && !reincluindoPromo && !forcandoPromo && !desforcandoPromo &&
      input.desconto != null && newDesconto > 0;

    // MD-1: desconto manual por item em faixas (% sobre o BRUTO do item).
    //   0–7% livre · >7–10% senha CAIXA · >10% senha GERENTE + justificativa.
    //   Campanha ativa → bloqueia desconto avulso ADICIONAL (prevalece a promoção).
    //   Pra TIRAR a promoção de um item, usa-se excludePromo (acima), sem senha.
    if (isManualDiscount) {
      if (sale.activePromotion && sale.activePromotion !== 'NONE') {
        throw new BadRequestException(
          'Promoção ativa — desconto avulso por item bloqueado. Pra tirar a promoção de uma peça que não participa, use "Remover desconto" (sem senha).',
        );
      }
      const pct = bruto > 0 ? (newDesconto / bruto) * 100 : 0;
      await this.requireDiscountAuth(pct, input.password, input.motivo, await this.storeCodeDaVenda(input.saleId));
    }

    const newTag = excluindoPromo
      ? 'SEM_PROMO'
      : reincluindoPromo || forcandoPromo || desforcandoPromo
      ? null // volta pro automático — o applyAutoDiscounts define a tag final
      : isManualDiscount
      ? 'MANUAL'
      : input.desconto != null && newDesconto === 0
      ? null
      : item.promoTag;

    // forcarPromo: liga no forçar, desliga no des-forçar E no excluir (tirar da
    // promo un-força também). Edição de qty/desconto não mexe na flag.
    const newForcar = forcandoPromo
      ? true
      : desforcandoPromo || excluindoPromo
      ? false
      : (item.forcarPromo ?? false);

    const updated = await (this.prisma as any).pdvSaleItem.update({
      where: { id: item.id },
      data: {
        qty: newQty,
        desconto: newDesconto,
        total: bruto - newDesconto,
        promoTag: newTag,
        forcarPromo: newForcar,
      },
    });
    if (excluindoPromo || reincluindoPromo || forcandoPromo || desforcandoPromo) {
      // O rastro do clique: a linha guarda só o estado final (tag + flag), e a
      // pergunta "quem deu esse desconto?" chega dias depois.
      this.logger.log(
        `[pdv-promo] venda ${input.saleId} loja ${sale.storeCode || '?'} · item ${item.sku} ` +
          `${excluindoPromo ? 'TIRADO da' : forcandoPromo ? 'POSTO na' : 'devolvido à regra da'} campanha ${sale.activePromotion || 'NONE'}`,
      );
    }
    await this.applyAutoDiscounts(input.saleId);
    await this.recalcTotals(input.saleId);
    // PERF: devolve a venda COMPLETA junto (mesmo padrão do bipe) — o PDV não
    // precisa mais de um segundo GET /pdv/sales/:id a cada +/− de quantidade.
    // `item` fica pra quem já consumia o retorno antigo.
    return { ...updated, item: updated, sale: await this.getSale(input.saleId) };
  }

  /**
   * Aplica desconto na VENDA INTEIRA (additionalDiscount, somado por cima
   * dos descontos individuais dos itens).
   * Salva no campo `desconto` da venda, e o `total` é recalculado.
   */
  /**
   * Aplica desconto EXTRA da venda inteira (independente dos descontos de
   * cada item). Soma com os descontos de item pra formar a economia total.
   *
   * Exemplo: subtotal=100, item1 tem desconto manual de 5, user define
   * setSaleDiscount(10) → economia total = 5+10 = 15, total = 85.
   */
  // MD-1: desconto avulso em faixas. % sobre o subtotal BRUTO.
  //   0..livre = sem senha · >livre..caixa = senha CAIXA · >caixa = GERENTE + justificativa.
  //   As faixas (livre/caixa) são configuráveis na tela /retaguarda/descontos-senhas.
  private async requireDiscountAuth(pct: number, password?: string, motivo?: string, storeCode?: string) {
    const { freeUpToPct, caixaUpToPct } = await this.accessPolicy.getThresholds();
    if (pct > caixaUpToPct + 1e-9) {
      validateMinLevel(password, 'GERENTE', storeCode); // lança se senha < GERENTE
      if (!motivo || String(motivo).trim().length < 3) {
        throw new BadRequestException(
          `Justificativa obrigatória para desconto acima de ${caixaUpToPct}%`,
        );
      }
    } else if (pct > freeUpToPct + 1e-9) {
      validateMinLevel(password, 'CAIXA', storeCode); // lança se senha < CAIXA
    }
  }

  /** Loja da venda — contexto pros PINs com escopo de loja (dono 29/07). */
  private async storeCodeDaVenda(saleId: string): Promise<string | undefined> {
    try {
      const s = await (this.prisma as any).pdvSale.findUnique({
        where: { id: saleId },
        select: { storeCode: true },
      });
      return s?.storeCode || undefined;
    } catch {
      return undefined;
    }
  }

  async setSaleDiscount(input: { saleId: string; desconto: number; password?: string; motivo?: string }) {
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: input.saleId },
      include: { items: true },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    if (sale.status !== 'open') throw new BadRequestException('Venda já fechada');

    const desconto = Math.max(0, input.desconto || 0);

    // MD-1: campanha ativa → prevalece a promoção, desconto avulso bloqueado.
    if (desconto > 0 && sale.activePromotion && sale.activePromotion !== 'NONE') {
      throw new BadRequestException(
        'Promoção/campanha ativa — desconto avulso bloqueado (prevalece o desconto da campanha).',
      );
    }
    // MD-1: senha por faixa, % sobre o subtotal BRUTO (preço cheio).
    const subtotalBruto = sale.items.reduce((s: number, i: any) => s + i.precoUnit * i.qty, 0);
    const pct = subtotalBruto > 0 ? (desconto / subtotalBruto) * 100 : 0;
    await this.requireDiscountAuth(pct, input.password, input.motivo);

    // Soma dos itens líquidos (já com descontos individuais aplicados)
    const subtotalLiquido = sale.items.reduce((s: number, i: any) => s + (i.total || 0), 0);
    if (desconto > subtotalLiquido) {
      throw new BadRequestException(
        `Desconto extra (R$${desconto.toFixed(2)}) maior que o subtotal líquido (R$${subtotalLiquido.toFixed(2)})`,
      );
    }

    await (this.prisma as any).pdvSale.update({
      where: { id: sale.id },
      data: {
        desconto,
        // CENTAVO (10/08): total sempre em centavos fechados (ver recalcTotals).
        total: Math.max(0, Math.round((subtotalLiquido - desconto) * 100) / 100),
      },
    });
    // PERF: venda completa (com items/payments) — evita o GET extra do PDV.
    return this.getSale(sale.id);
  }

  async removeItem(input: { saleId: string; itemId: string }) {
    const item = await (this.prisma as any).pdvSaleItem.findUnique({
      where: { id: input.itemId },
    });
    if (!item || item.saleId !== input.saleId)
      throw new NotFoundException('Item não encontrado nessa venda');

    // Bloqueia remoção de item em venda já fechada (mesmo guard de setSaleDiscount).
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: input.saleId },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    if (sale.status !== 'open') throw new BadRequestException('Venda já fechada');

    await (this.prisma as any).pdvSaleItem.delete({ where: { id: item.id } });
    await this.applyAutoDiscounts(input.saleId);
    await this.recalcTotals(input.saleId);
    // PERF: venda completa no retorno — evita o GET extra do PDV (ver addItem).
    return { ok: true, sale: await this.getSale(input.saleId) };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // ENGINE DE PROMOÇÕES AUTOMÁTICAS
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Aplica APENAS a campanha promocional ATIVA da venda (exclusiva).
   *
   * Campanhas disponíveis (sale.activePromotion):
   *   - 'POR_TERMO'     → a campanha da retaguarda (hoje "Inverno 30%", 15/09/2026):
   *                       peça cujo texto casa com um termo, menos a família tirada
   *                       na mão — a MESMA régua do site (`common/promo-por-termo.ts`)
   *   - 'ANTIGOS'       → cadastro até 31/12/2023, MODA: R$ 49,90 até 149,90 e
   *                       R$ 99,90 acima (`common/promo-antigos.ts`, 23/10/2026)
   *   - 'FOUR_FOR_THREE' → carrinho com ≥4 peças, a menor sai de graça (1 un)
   *   - null/'NONE'     → SEM promoção (zera todos os descontos auto)
   *
   * 'YEAR_BASED' (liquida antigos 50%) saiu do ar em 15/09/2026: venda que
   * ficou aberta com ele é recalculada como NONE.
   *
   * As campanhas NÃO são acumulativas — só uma roda por vez.
   * Desconto manual (item ou venda) é separado e não é tocado por aqui.
   *
   * Defensivo: se a coluna `promoTag`/`active_promotion` não existir no DB
   * (db push pendente), tenta sem ela e loga o erro pra debug.
   */
  /** REF + data de cadastro dos códigos da venda, do cadastro nativo (`product`). */
  private async cadastroParaAntigos(
    skus: string[],
  ): Promise<Map<string, { ref: string | null; dataAlt: Date | null }>> {
    const lista = Array.from(new Set(skus.filter(Boolean)));
    const out = new Map<string, { ref: string | null; dataAlt: Date | null }>();
    if (!lista.length) return out;
    const rows: any[] = await (this.prisma as any).product.findMany({
      where: { codigo: { in: lista } },
      select: { codigo: true, ref: true, dataAlt: true },
    });
    for (const r of rows) {
      out.set(String(r.codigo).trim(), { ref: r.ref ?? null, dataAlt: r.dataAlt ?? null });
    }
    return out;
  }

  private async applyAutoDiscounts(saleId: string, knownPromotion?: string | null) {
    // PERF: quem já tem a promoção ativa em mãos (addItem) passa por parâmetro
    // e economiza uma ida ao banco por bipe.
    let activePromotion: string;
    if (knownPromotion !== undefined) {
      activePromotion = knownPromotion || 'NONE';
    } else {
      const sale = await (this.prisma as any).pdvSale.findUnique({
        where: { id: saleId },
        select: { activePromotion: true },
      });
      activePromotion = (sale as any)?.activePromotion || 'NONE';
    }
    if (activePromotion === 'YEAR_BASED') {
      // A venda aberta antes do deploy de 15/09 perde os 50% no próximo
      // recálculo, e o seletor da tela deixa de mostrar uma campanha que não
      // existe mais.
      activePromotion = 'NONE';
      await (this.prisma as any).pdvSale
        .update({ where: { id: saleId }, data: { activePromotion: null } })
        .catch(() => undefined);
    }

    const items = await (this.prisma as any).pdvSaleItem.findMany({
      where: { saleId },
      orderBy: { createdAt: 'asc' },
    });
    if (!items.length) return;

    // Função pra zerar promo automática de todos itens (preserva desconto manual? não — autodesconto sobrescreve)
    const updates: Array<{ id: string; desconto: number; total: number; tag: string | null }> = [];

    // Helper: itens "travados" que a promoção automática NUNCA toca:
    //   - promoTag='MANUAL'    → desconto fixado pela vendedora.
    //   - promoTag='SEM_PROMO' → peça que a loja tirou da campanha (não participa).
    //   - promoTag='MARCADO' COM desconto → a peça saiu da loja com um preço
    //     combinado com a cliente (promo do dia da marcação ou desconto de
    //     senha). Aplicar a campanha de novo daria desconto em cima de desconto
    //     — a peça de R$ 80 marcada por R$ 40 fecharia a R$ 20 (31/08). Marcado
    //     SEM desconto continua elegível: é peça a preço cheio, e a campanha do
    //     dia do fechamento vale pra ela como pra qualquer outra.
    // Promoção automática só mexe nos demais.
    const isManual = (it: any) =>
      it.promoTag === 'MANUAL' ||
      it.promoTag === 'SEM_PROMO' ||
      (it.promoTag === 'MARCADO' && Number(it.desconto) > 0);

    if (activePromotion === 'NONE' || !activePromotion) {
      // Zera tudo (apenas resetando o que veio de promo automática)
      for (const it of items as any[]) {
        if (isManual(it)) continue; // preserva manual
        // Etiqueta que o próprio motor escreveu ("PROMO…", "4 LEVA…", "Sem
        // promo…", as do 50% antigo) é auto e zera — senão "🚫 Sem promo"
        // ficava na linha de uma venda sem campanha nenhuma.
        const wasAuto = !it.promoTag || /^(PROMO|4 LEVA|Sem promo|Sem data|Básico)/.test(it.promoTag);
        if (wasAuto) {
          const bruto = it.precoUnit * it.qty;
          updates.push({ id: it.id, desconto: 0, total: bruto, tag: null });
        }
      }
    } else if (activePromotion === 'POR_TERMO') {
      /**
       * CAMPANHA POR TERMO (dono, 15/09/2026) — a MESMA régua da vitrine e da
       * trava do carrinho, decidida pelo texto do CÓDIGO bipado no espelho
       * `wincred_produtos` (a fonte do site). Peça fora do espelho decide pelo
       * que o item gravou no bipe.
       *
       * Sem régua não se adivinha desconto: o erro SOBE e a vendedora vê — dá
       * pra seguir a venda tirando a campanha ("Nenhuma").
       *
       * O total parte do preço unitário COM desconto × quantidade (e não do
       * desconto subtraído), senão o caixa cobraria 1 centavo diferente do site
       * em preço como R$ 99,95.
       *
       * ── A LINHA QUE A VENDEDORA PÔS (⬆️, `forcarPromo`) ──
       * Peça que a régua deixou fora entra NESTA linha, nesta venda: nada vai
       * pro cadastro nem pra outra venda. Vale por cima de QUALQUER motivo da
       * régua — palavra que exclui, família tirada pela matriz, linha básica
       * (dono, 15/09/2026: "botão de incluir e excluir em TODOS os itens"). A
       * régua decide o automático; a linha da venda é decisão da vendedora.
       * Só a campanha desligada não dá desconto a ninguém.
       */
      const regra = await this.promoCampanha.regra();
      const catalogo = await this.promoCampanha.linhasPorCodigo(
        (items as any[]).map((it) => String(it.sku || '')),
      );
      for (const it of items as any[]) {
        if (isManual(it)) continue; // preserva manual
        const linha = catalogo.get(String(it.sku || '').trim()) ?? {
          codigo: String(it.sku || ''), ref: it.ref, descricao: it.descricao, descricaoPdv: null, grupo: null,
        };
        const d = regra.decidir(linha);
        const pelaVendedora = !d.entra && !!it.forcarPromo && regra.ligada;
        if (d.entra || pelaVendedora) {
          const r = totalDoItemComDesconto(it.precoUnit, it.qty, regra.config.pct);
          updates.push({
            id: it.id,
            desconto: r.desconto,
            total: r.total,
            tag: pelaVendedora ? `${regra.rotulo} · na mão` : regra.rotulo,
          });
        } else {
          const bruto = it.precoUnit * it.qty;
          const tag = !regra.ligada
            ? 'Sem promo · campanha desligada'
            : d.criterio === 'excecao'
              ? 'Sem promo · tirada'
              : d.criterio === 'exclusao'
                ? 'Sem promo · excluída'
                : d.criterio === 'basico'
                  ? 'Básico · sem promo' // a etiqueta de sempre — o front já a conhece
                  : 'Sem promo';
          updates.push({ id: it.id, desconto: 0, total: bruto, tag });
        }
      }
    } else if (activePromotion === PROMO_ANTIGOS) {
      /**
       * ANTIGOS ATÉ 2023 (dono, 23/10/2026) — preço FIXO por faixa: cadastro
       * até 31/12/2023, MODA, R$ 49,90 até 149,90 e R$ 99,90 acima. Régua em
       * `common/promo-antigos.ts`. Só no PDV: o site não aplica.
       *
       * A data e a REF saem do cadastro NATIVO (`product`, a mesma fonte do
       * bipe e da consulta de promoção); peça fora dele decide sem data, ou
       * seja, fica fora — salvo o ⬆️ da vendedora. Erro de leitura SOBE, igual
       * à campanha por termo: sem a lista de básicos não se adivinha desconto.
       */
      const skus = (items as any[]).filter((it) => !isManual(it)).map((it) => String(it.sku || '').trim());
      const [basicos, cadastro] = await Promise.all([
        this.promoCampanha.basicos(),
        this.cadastroParaAntigos(skus),
      ]);
      for (const it of items as any[]) {
        if (isManual(it)) continue;
        const c = cadastro.get(String(it.sku || '').trim());
        const d = decidirAntigos(
          { ref: c?.ref ?? it.ref, codigo: it.sku, dataCadastro: c?.dataAlt ?? null, preco: it.precoUnit },
          basicos,
          !!it.forcarPromo,
        );
        if (d.entra && d.precoFaixa != null) {
          const r = totalDoItemAntigos(it.precoUnit, it.qty, d.precoFaixa);
          updates.push({
            id: it.id,
            desconto: r.desconto,
            total: r.total,
            tag: rotuloAntigos(d.precoFaixa, d.criterio !== 'faixa'),
          });
        } else {
          const tag =
            d.criterio === 'basico'
              ? 'Básico · sem promo'
              : d.criterio === 'nova'
                ? 'Sem promo · cadastro 2024+'
                : d.criterio === 'sem_data'
                  ? 'Sem promo · sem data'
                  : 'Sem promo · já custa menos';
          updates.push({ id: it.id, desconto: 0, total: it.precoUnit * it.qty, tag });
        }
      }
    } else if (activePromotion === 'FOUR_FOR_THREE') {
      const totalPecas = (items as any[]).reduce((s, i) => s + i.qty, 0);
      // Zera todos os descontos auto primeiro (preserva manuais)
      for (const it of items as any[]) {
        if (isManual(it)) continue;
        const bruto = it.precoUnit * it.qty;
        updates.push({ id: it.id, desconto: 0, total: bruto, tag: null });
      }
      if (totalPecas >= 4) {
        // Acha o item de MENOR preço unitário (ignorando os com desconto MANUAL,
        // que ficam preservados — não pode dar de graça um que já tem desconto fixo)
        const elegiveis = (items as any[]).filter((i) => !isManual(i));
        if (elegiveis.length > 0) {
          const menorPreco = Math.min(...elegiveis.map((i) => i.precoUnit));
          const menorIdx = (items as any[]).findIndex(
            (i) => !isManual(i) && i.precoUnit === menorPreco,
          );
          if (menorIdx >= 0) {
            const it = (items as any[])[menorIdx];
            const bruto = it.precoUnit * it.qty;
            // Desconta 1 unidade
            const desconto = Math.round(it.precoUnit * 100) / 100;
            updates[menorIdx] = {
              id: it.id,
              desconto,
              total: Math.round((bruto - desconto) * 100) / 100,
              tag: '4 LEVA 3 · 1 grátis',
            };
          }
        }
      }
    }

    // Persiste — defensivo contra coluna inexistente
    for (const u of updates) {
      try {
        await (this.prisma as any).pdvSaleItem.update({
          where: { id: u.id },
          data: { desconto: u.desconto, total: u.total, promoTag: u.tag },
        });
      } catch (e: any) {
        // Se promoTag não existe no DB, tenta sem ele
        if (/promoTag|promo_tag|Unknown/i.test(e?.message || '')) {
          this.logger.warn(`[pdv] coluna promo_tag não existe — rodar prisma db push. Salvando sem tag.`);
          try {
            await (this.prisma as any).pdvSaleItem.update({
              where: { id: u.id },
              data: { desconto: u.desconto, total: u.total },
            });
          } catch (e2) {
            this.logger.error(`[pdv] update item ${u.id} falhou: ${(e2 as Error).message}`);
          }
        } else {
          this.logger.error(`[pdv] update item ${u.id} falhou: ${e?.message}`);
        }
      }
    }
  }

  /**
   * Define a campanha promocional ATIVA da venda (exclusiva).
   * Recalcula tudo automaticamente.
   */
  async setPromotion(input: { saleId: string; promotion: string | null }) {
    // PDV com a tela VELHA aberta (sem hard-refresh depois do deploy de 15/09)
    // ainda manda o "Liquida antigos". Trocar calado por NONE deixaria a
    // vendedora achando que deu o desconto — então fala alto e diz o que fazer.
    if (input.promotion === 'YEAR_BASED') {
      throw new BadRequestException(
        'A promoção "Liquida antigos" saiu do ar. Atualize a tela (Ctrl+Shift+R) pra ver a campanha nova.',
      );
    }
    const allowed = ['POR_TERMO', PROMO_ANTIGOS, 'FOUR_FOR_THREE', 'NONE'];
    const promo = input.promotion && allowed.includes(input.promotion) ? input.promotion : 'NONE';
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: input.saleId },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    if (sale.status !== 'open') throw new BadRequestException('Venda já fechada');
    if (promo === 'POR_TERMO') {
      const regra = await this.promoCampanha.regra();
      if (!regra.ligada) {
        throw new BadRequestException(
          regra.config.ativa
            ? `A campanha ${regra.config.nome} está ${regra.motivoDesligada} — não há desconto pra aplicar.`
            : 'A campanha está desligada na retaguarda — não há desconto pra aplicar.',
        );
      }
    }

    try {
      await (this.prisma as any).pdvSale.update({
        where: { id: input.saleId },
        data: { activePromotion: promo === 'NONE' ? null : promo },
      });
    } catch (e: any) {
      // Se coluna não existe, avisa
      if (/activePromotion|active_promotion|Unknown/i.test(e?.message || '')) {
        throw new BadRequestException(
          'Coluna active_promotion não existe no banco — rode `npx prisma db push` no Railway',
        );
      }
      throw e;
    }

    await this.applyAutoDiscounts(input.saleId);
    await this.recalcTotals(input.saleId);
    return this.getSale(input.saleId);
  }

  /**
   * Recalcula totais da venda a partir dos itens.
   * - subtotal = soma bruta dos itens (sem nenhum desconto)
   * - desconto = soma dos descontos individuais dos itens + desconto da venda
   * - total = subtotal - desconto
   *
   * Preserva o desconto manual aplicado na VENDA inteira (campo `desconto`
   * tem dois usos: aqui guarda total geral; setSaleDiscount sobrescreve
   * só com adicional do nível venda).
   *
   * Estratégia simples: total = soma de items.total - extraDescontoVenda
   * (onde extraDescontoVenda é guardado em paymentDetails.saleDiscountExtra).
   * Pra MVP: total = soma items.total. Desconto manual reaplica via setSaleDiscount.
   */
  /**
   * SEMÂNTICA NOVA (corrigida):
   *   sale.desconto = APENAS o desconto EXTRA da venda inteira (não inclui
   *   descontos individuais de cada item). É independente.
   *
   *   subtotal      = soma(precoUnit × qty)              ← bruto da venda
   *   descontoItens = soma(item.desconto)                ← descontos individuais
   *   sale.desconto = extra da venda (definido em setSaleDiscount)
   *   total         = subtotal - descontoItens - sale.desconto
   *
   * Antes a lógica "absorvia" o desconto do item dentro de sale.desconto
   * mantendo o agregado fixo — confuso pra vendedora ("apliquei 10% no item
   * e o total não muda"). Agora os 2 são independentes e somam.
   */
  private async recalcTotals(saleId: string) {
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: saleId },
      select: { desconto: true, items: { select: { precoUnit: true, qty: true, desconto: true, total: true } } },
    });
    if (!sale) return;
    const items = sale.items;
    // CENTAVO (10/08): arredonda subtotal/total pra 2 casas. Sem isso a venda
    // guardava fração de centavo (preço/desconto quebrado) e o caixa não
    // conseguia pagar o valor que a própria tela mostrava.
    const cents = (v: number) => Math.round(v * 100) / 100;
    const subtotal = cents(items.reduce((s: number, i: any) => s + (i.precoUnit * i.qty), 0));
    const descontoItens = cents(items.reduce((s: number, i: any) => s + (i.desconto || 0), 0));
    const saleExtra = sale.desconto || 0;
    // Garante que extra + descontoItens não excede subtotal (clipa se passar)
    const extraClipado = Math.max(0, Math.min(saleExtra, subtotal - descontoItens));
    const total = Math.max(0, cents(subtotal - descontoItens - extraClipado));
    await (this.prisma as any).pdvSale.update({
      where: { id: saleId },
      // NÃO toca em sale.desconto aqui — só atualiza se foi clipado
      data: extraClipado !== saleExtra
        ? { subtotal, desconto: extraClipado, total }
        : { subtotal, total },
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // CLIENTE
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Existe pagamento PAGO no gateway por trás destes `details`? Devolve o
   * rótulo ("Pagar.me <id>") ou null.
   *
   * Lê do NOSSO banco (o que o webhook/reconciliador já persistiu) — nunca
   * bate na API do gateway: caminho de venda não pode depender de rede de
   * terceiro. Falha de leitura devolve null (segue a regra normal).
   */
  private async pagamentoJaPagoNoGateway(details: any): Promise<string | null> {
    try {
      const pagarmeId = String(details?.pagarmeOrderId || '').trim();
      if (pagarmeId) {
        const r = await (this.prisma as any).pagarmePayment.findFirst({
          where: { pagarmeOrderId: pagarmeId, status: 'paid' },
          select: { pagarmeOrderId: true },
        });
        if (r) return `Pagar.me ${pagarmeId}`;
      }
      // Venda online por PIX grava o id do PagBank em pagbankOrderId E pixTxid.
      const pagbankId = String(details?.pagbankOrderId || details?.pixTxid || '').trim();
      if (pagbankId) {
        const r = await (this.prisma as any).pagbankPayment.findFirst({
          where: { pagbankOrderId: pagbankId, status: 'paid' },
          select: { pagbankOrderId: true },
        });
        if (r) return `PagBank ${pagbankId}`;
      }
    } catch (e: any) {
      this.logger.warn(`[pdv] não deu pra conferir pagamento no gateway: ${e?.message || e}`);
    }
    return null;
  }

  async setCustomer(input: {
    saleId: string;
    cpf?: string;
    name?: string;
    email?: string;
    phone?: string;
    // Endereço (essencial pra venda online — WhatsApp/Instagram)
    cep?: string;
    endereco?: string;
    numero?: string;
    complemento?: string;
    bairro?: string;
    cidade?: string;
    uf?: string;
  }) {
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: input.saleId },
      select: { id: true, status: true, nfceStatus: true },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    // Permite atualizar customer se:
    //  - Venda em aberto (fluxo normal — antes de finalizar) OU
    //  - Venda finalizada MAS NFC-e ainda NÃO foi AUTORIZADA pela SEFAZ
    //
    // BUG FIX (2026-06): o canUpdate antigo era `!sale.nfceStatus`, mas o
    // finalize() SEMPRE seta nfceStatus='preview' (do stub). Resultado: o
    // PATCH /customer rejeitava o CPF avulso depois do pagamento mesmo
    // antes da emissão real. Agora só bloqueia se a NFC-e foi efetivamente
    // autorizada pela SEFAZ (XML enviado, chave de acesso protocolada).
    // Estados aceitos pra update: 'preview' (stub local), 'rejected' (SEFAZ
    // recusou, vendedora corrige e tenta de novo), null (skipped/sem stub).
    const canUpdate =
      sale.status === 'open' ||
      (sale.status === 'finalized' && sale.nfceStatus !== 'authorized');
    if (!canUpdate) {
      throw new BadRequestException(
        sale.nfceStatus === 'authorized'
          ? 'NFC-e já foi autorizada pela SEFAZ — não dá pra alterar dados do cliente'
          : 'Venda já finalizada',
      );
    }

    // Quando atualiza dados do cliente em venda já finalizada com stub de
    // NFC-e pendente (preview/rejected), invalida campos derivados pra
    // forçar regeneração com os dados novos no próximo emit().
    if (sale.status === 'finalized' && sale.nfceStatus && sale.nfceStatus !== 'authorized') {
      // Não precisa limpar explicitamente — o emit() sobrescreve nfceXml/
      // nfceChave/nfceNumero quando regenera. Mas resetar nfceStatus pra
      // 'preview' garante consistência se vendedora vier de um 'rejected'.
      this.logger.log(
        `[pdv] CPF/dados atualizados em venda finalizada ${input.saleId.slice(0, 8)} ` +
        `(nfceStatus=${sale.nfceStatus}) — emit() vai regenerar XML`,
      );
    }

    // Constrói update dinamicamente — só sobrescreve campos enviados.
    // Importante: se vendedora quer só ADICIONAR CPF, não pode zerar nome/email/etc.
    const data: any = {};
    if (input.cpf !== undefined) data.customerCpf = input.cpf?.replace(/\D/g, '') || null;
    if (input.name !== undefined) data.customerName = input.name?.trim() || null;
    if (input.email !== undefined) data.customerEmail = input.email?.trim() || null;
    if (input.phone !== undefined) data.customerPhone = input.phone?.replace(/\D/g, '') || null;
    // Endereço — só limpa máscara do CEP; resto trim
    if (input.cep !== undefined) data.customerCep = input.cep?.replace(/\D/g, '') || null;
    if (input.endereco !== undefined) data.customerEndereco = input.endereco?.trim() || null;
    if (input.numero !== undefined) data.customerNumero = input.numero?.trim() || null;
    if (input.complemento !== undefined) data.customerComplemento = input.complemento?.trim() || null;
    if (input.bairro !== undefined) data.customerBairro = input.bairro?.trim() || null;
    if (input.cidade !== undefined) data.customerCidade = input.cidade?.trim() || null;
    if (input.uf !== undefined) data.customerUf = input.uf?.trim().toUpperCase().slice(0, 2) || null;

    const atualizada = await (this.prisma as any).pdvSale.update({
      where: { id: sale.id },
      data,
    });

    // GRAVA NA CLIENTE, não só na venda (01/08). Antes o endereço ficava só
    // nesta venda: a atendente digitava, salvava, e na compra seguinte estava
    // vazio de novo — e a ficha do CRM nunca via. Foi o que o dono relatou.
    //
    // Agora o CPF é a chave: os dados sobem pra base mestra e valem em
    // QUALQUER loja e no site, que é o cadastro único desenhado hoje.
    //
    // Best-effort de propósito: se isto falhar, a venda continua. Travar o
    // atendimento porque o CRM não respondeu seria trocar um problema pequeno
    // por um grande.
    void this.persistirClienteNoCrm(input).catch((e) =>
      this.logger.warn(`[pdv] cliente não replicado no CRM: ${e?.message}`),
    );

    return atualizada;
  }

  /**
   * Sobe os dados digitados no PDV pra base mestra de clientes (CRM), usando o
   * CPF como identidade da pessoa.
   *
   * Só grava o que veio preenchido — nunca apaga dado existente com vazio. A
   * atendente que preenche só o telefone não pode zerar o e-mail que já estava
   * lá.
   */
  private async persistirClienteNoCrm(input: {
    cpf?: string; name?: string; email?: string; phone?: string;
    cep?: string; endereco?: string; numero?: string; complemento?: string;
    bairro?: string; cidade?: string; uf?: string;
  }): Promise<void> {
    const cpf = String(input.cpf || '').replace(/\D/g, '');
    if (cpf.length !== 11) return; // sem CPF não há identidade de pessoa

    const nome = String(input.name || '').trim();
    const email = String(input.email || '').trim().toLowerCase();
    const fone = String(input.phone || '').replace(/\D/g, '');

    const existente = await (this.prisma as any).customer.findFirst({ where: { cpf } });

    const cliente = existente
      ? await (this.prisma as any).customer.update({
          where: { id: existente.id },
          data: {
            ...(nome ? { name: nome } : {}),
            ...(email ? { email } : {}),
            ...(fone ? { whatsapp: fone } : {}),
          },
        })
      : await (this.prisma as any).customer.create({
          data: {
            cpf,
            name: nome || null,
            email: email || null,
            whatsapp: fone || null,
            originSource: 'physical',
          },
        });

    // Endereço: só grava se veio algo além do CEP solto.
    const temEndereco = [input.endereco, input.cidade, input.bairro].some(
      (v) => String(v || '').trim(),
    );
    if (!temEndereco) return;

    const cep = String(input.cep || '').replace(/\D/g, '') || null;
    const dados = {
      cep,
      street: String(input.endereco || '').trim() || null,
      number: String(input.numero || '').trim() || null,
      complement: String(input.complemento || '').trim() || null,
      district: String(input.bairro || '').trim() || null,
      city: String(input.cidade || '').trim() || null,
      state: String(input.uf || '').trim().toUpperCase() || null,
    };

    // Atualiza o endereço principal em vez de empilhar um novo a cada venda —
    // senão a ficha vira uma lista de repetições do mesmo lugar.
    const principal = await (this.prisma as any).customerAddress.findFirst({
      where: { customerId: cliente.id, isPrimary: true, active: true },
    });
    if (principal) {
      await (this.prisma as any).customerAddress.update({
        where: { id: principal.id }, data: dados,
      });
    } else {
      await (this.prisma as any).customerAddress.create({
        data: { customerId: cliente.id, type: 'entrega', isPrimary: true, ...dados },
      });
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  // FINALIZAÇÃO + PAGAMENTO + NFC-e (stub)
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Finaliza venda. 2 modos:
   *
   * MODO LEGADO (1 forma só): { paymentMethod, paymentDetails }
   *   → cria 1 pagamento parcial com valor total
   *
   * MODO SPLIT (várias formas): omitir paymentMethod
   *   → usa os pagamentos já adicionados via addPayment()
   *
   * Em ambos, soma(payments) precisa = total da venda.
   */
  async finalize(input: {
    saleId: string;
    paymentMethod?: string;
    paymentDetails?: any;
    /** Loja do usuário logado (vem do JWT) — usada como fallback se o
     *  storeCode da venda divergir do caixa aberto. */
    userStoreCode?: string;
    /** TRAVA DE SEGURANÇA: sessão em modo treino (header x-training-mode).
     *  Vale como treino mesmo se a venda foi criada ANTES de ligar o modo
     *  (sem isTraining) — impede baixa de estoque/Wincred reais em treino. */
    trainingRequest?: boolean;
    /** FORMA DE ENTREGA da venda online, REGRAVADA aqui (17/08). O front
     *  marca o botão na hora e manda o POST /entrega em fire-and-forget: se o
     *  POST falha, ou se a venda ainda nem existia no clique, ou se o cron
     *  do PIX fecha antes, a tela mostra SEDEX e o banco está vazio — e o
     *  pedido nasce "Entrega (não informada)" (ON-000005, ON-000006). A
     *  escolha que está na tela no momento do fechamento é a verdade. */
    entregaTipo?: string | null;
    entregaStoreCode?: string | null;
    /** AS PEÇAS JÁ ESTÃO NA LOJA (26/08) — resposta da vendedora no motoboy
     *  que sai da própria loja. `undefined` aqui NÃO apaga o que ela já
     *  respondeu no POST /entrega: o valor da venda é o fallback. */
    entregaPecasNaMao?: boolean | null;
  }) {
    let sale = await this.getSale(input.saleId);

    // Regrava a entrega ANTES de qualquer coisa: é o que o pedido online lê.
    // Só quando o front mandou algo — venda fechada pelo cron do PIX não
    // passa por aqui com body, e não pode apagar o que a vendedora escolheu.
    if (sale.status === 'open' && input.entregaTipo) {
      try {
        await this.setEntrega(
          sale.id,
          input.entregaTipo,
          input.entregaStoreCode ?? null,
          typeof input.entregaPecasNaMao === 'boolean'
            ? input.entregaPecasNaMao
            : (sale as any).entregaPecasNaMao,
        );
        sale = await this.getSale(input.saleId);
      } catch (e: any) {
        // Regra A do motoboy ou loja de retirada inválida: erro DE VERDADE —
        // sobe pra vendedora corrigir, não fecha venda com entrega errada.
        if (e instanceof BadRequestException) throw e;
        this.logger.warn(`[pdv] finalize: falha ao regravar entrega da venda ${sale.id}: ${e?.message || e}`);
      }
    }
    // IDEMPOTENTE: se a venda ja esta finalized, retorna OK sem refazer nada.
    // Cobre race condition de double-click no botao Finalizar + auto-finalize
    // (setTimeout 80ms dispara depois de adicionarPagamento). Antes lancava
    // 400 "Venda ja esta finalized" e a vendedora via erro chato na tela
    // mesmo a venda tendo fechado certo no banco.
    if (sale.status === 'finalized') {
      this.logger.warn(
        `[pdv] finalize chamado em venda ja finalized ${sale.id} — retornando OK (idempotente)`,
      );
      return { ok: true, sale, nfcePreview: null };
    }
    if (sale.status !== 'open')
      throw new BadRequestException(`Venda já está ${sale.status}`);
    if (!sale.items?.length) throw new BadRequestException('Carrinho vazio');
    // Total < 0 sempre é erro de cálculo. Total === 0 é OK em TROCA PAR
    // (cliente devolve peça igual ao valor da nova → vale_troca cobre 100%).
    // Nesse caso a NFC-e original já cobriu o ICMS; a troca é só substituição
    // fiscal e não tem fato gerador novo. Quem valida que existe vale_troca
    // pra cobrir é o guard de payments + sumPaidValue logo abaixo.
    if (sale.total < 0) throw new BadRequestException('Total da venda inválido (< 0)');

    // Nota: a validação de CNPJ esperado vs config NFC-e (Store.expectedCnpj
    // vs NfceConfig.cnpj) foi removida do finalize — admin gerencia esse
    // mapeamento manualmente via /retaguarda/lojas, e ÀS VEZES alterna a
    // empresa emissora propositalmente (ex: SOROCABA normalmente fatura por
    // T.O. RISSUTTO mas eventualmente por LURDS PLUS SIZE por questão
    // contábil). O relatório fiscal /retaguarda/relatorio-fiscal mostra
    // inconsistências de forma informativa, sem bloquear operação.

    // GATE: precisa de caixa aberto na loja pra finalizar.
    // Se a venda foi criada antes do caixa abrir, vincula agora.
    let cashSessionId = sale.cashSessionId;
    if (!cashSessionId) {
      // Tenta primeiro pelo storeCode da venda
      let sess = await this.cash.getCurrentSession(sale.storeCode);

      // Fallback: se não tem caixa pra storeCode da venda mas o usuário
      // tem caixa aberto em OUTRA loja (sua loja vinculada), reconcilia:
      // atualiza o storeCode da venda pra refletir onde a vendedora está
      // operando agora. Isso resolve o caso "venda criada antes do
      // caixa abrir, com storeCode divergente do caixa atual".
      if (!sess && input.userStoreCode && input.userStoreCode !== sale.storeCode) {
        const userSess = await this.cash.getCurrentSession(input.userStoreCode);
        if (userSess) {
          this.logger.warn(
            `[pdv] reconciliando venda ${sale.id}: storeCode ${sale.storeCode} → ${input.userStoreCode} (caixa aberto na loja do usuário)`,
          );
          // Busca a Store pra atualizar storeCode + storeName juntos
          const newStore = await this.prisma.store.findUnique({
            where: { code: input.userStoreCode },
            select: { code: true, name: true },
          });
          await (this.prisma as any).pdvSale.update({
            where: { id: sale.id },
            data: {
              storeCode: input.userStoreCode,
              storeName: newStore?.name || sale.storeName,
            },
          });
          sale.storeCode = input.userStoreCode;
          if (newStore?.name) sale.storeName = newStore.name;
          sess = userSess;
        }
      }

      if (!sess) {
        // Mensagem de erro com diagnóstico — mostra qual storeCode foi consultado
        this.logger.warn(
          `[pdv] finalize REJEITADO (sem caixa): venda ${sale.id} storeCode=${sale.storeCode} userStoreCode=${input.userStoreCode || '—'}`,
        );
        throw new BadRequestException(
          `Não há caixa aberto na loja ${sale.storeCode}. ` +
            `Abra o caixa antes de finalizar a venda.`,
        );
      }
      cashSessionId = sess.id;
      await (this.prisma as any).pdvSale.update({
        where: { id: sale.id },
        data: { cashSessionId },
      });
    }

    // MODO LEGADO REMOVIDO: antes, se finalize recebesse "paymentMethod" no body,
    // o sistema DELETAVA todos os payments criados via /payments e gravava UM ÚNICO
    // com o método+total da venda. Isso quebrava SPLIT: vendedora fazia R$ 300 dinheiro
    // + R$ 800 cartão crédito, mas se algum trigger enviasse paymentMethod="credito",
    // o sistema deletava o "dinheiro 300" e criava um "credito 1100" — perdia o split.
    // O split agora é a UNICA fonte da verdade (sempre via POST /payments).
    if (input.paymentMethod) {
      this.logger.warn(
        `[pdv] finalize chamado com paymentMethod="${input.paymentMethod}" — IGNORADO. ` +
        `Use POST /payments antes pra registrar formas de pagamento.`,
      );
    }

    // GUARD: precisa ter PELO MENOS 1 forma de pagamento associada.
    // (defesa em profundidade — addPayment já valida, mas garante que ninguém
    // burle chamando finalize direto sem registrar payment.)
    // EXCEÇÃO (03/07): TROCA PAR com total ZERO — não há o que pagar, e
    // addPayment rejeita valor <= 0, então é IMPOSSÍVEL registrar payment.
    // Sem a exceção a vendedora ficava num loop: finalizar → escolher
    // vendedora → "sem forma de pagamento" → volta pra tela.
    const payments = await (this.prisma as any).pdvSalePayment.findMany({
      where: { saleId: sale.id },
      orderBy: { createdAt: 'asc' },
    });
    const totalZero = sale.total < 0.01; // total<0 já foi rejeitado acima
    if ((payments as any[]).length === 0 && !totalZero) {
      this.logger.warn(
        `[pdv] finalize REJEITADO (sem pagamento): venda ${sale.id} total=R$${Number(sale.total || 0).toFixed(2)}`,
      );
      throw new BadRequestException(
        'Venda nao pode ser finalizada sem forma de pagamento. ' +
          'Adicione PIX, cartao, dinheiro, crediario ou vale-troca antes.',
      );
    }

    // Verifica que pago = total
    const jaPago = await this.sumPaidValue(sale.id);
    if (Math.abs(jaPago - sale.total) > 0.01) {
      this.logger.warn(
        `[pdv] finalize REJEITADO (pago≠total): venda ${sale.id} ` +
          `total=R$${Number(sale.total || 0).toFixed(2)} pago=R$${jaPago.toFixed(2)} ` +
          `payments=[${(payments as any[]).map((p: any) => `${p.method}:${Number(p.valor || 0).toFixed(2)}`).join(', ')}]`,
      );
      throw new BadRequestException(
        `Total pago R$${jaPago.toFixed(2)} ≠ total venda R$${sale.total.toFixed(2)}. ` +
          `Faltam R$${(sale.total - jaPago).toFixed(2)}.`,
      );
    }

    // LOJA-CANAL NÃO TEM BALCÃO (23/12, LP-003020): venda 100% vale-troca na
    // loja 13/SITE sem entrega fechava como "troca par de balcão" — vale gasto,
    // estoque baixado numa loja sem arara e nenhum pedido/card. Recusa AQUI,
    // antes de gravar qualquer coisa: depois do finalize só sobra resgate na
    // mão. Régua (e a história) em `motivoLojaCanalSemEntrega`.
    const semEntrega = motivoLojaCanalSemEntrega({
      lojaCanal: ehLojaCanal(sale.storeCode),
      treino: !!(sale as any).isTraining || !!input.trainingRequest,
      temPeca: (sale.items || []).some((it: any) => this.isStockEligibleItem(it)),
      payments: payments as any[],
      entregaTipo: (sale as any).entregaTipo,
      entregaStoreCode: (sale as any).entregaStoreCode,
      customerCep: (sale as any).customerCep,
    });
    if (semEntrega) {
      this.logger.warn(
        `[pdv] finalize REJEITADO (loja-canal sem entrega): venda ${sale.id} loja=${sale.storeCode} ` +
          `entrega=${(sale as any).entregaTipo || '—'}/${(sale as any).entregaStoreCode || '—'}`,
      );
      throw new BadRequestException(semEntrega);
    }
    // 0 pagamentos (troca par zerada) → 'troca_par' · 1 → método dele · N → "MULTIPLO"
    const finalMethod =
      (payments as any[]).length === 0
        ? 'troca_par'
        : (payments as any[]).length === 1
        ? (payments as any[])[0].method
        : 'MULTIPLO';
    const finalDetails =
      (payments as any[]).length === 1
        ? (payments as any[])[0].details
        : JSON.stringify({
            split: (payments as any[]).map((p) => ({
              method: p.method,
              valor: p.valor,
              details: p.details ? JSON.parse(p.details) : null,
            })),
          });

    // VENDA ONLINE — quando TODAS as payments são 'venda_online', pula NFC-e
    // automática (cliente recebeu por fora, geralmente não pede nota). Se
    // depois precisar emitir, basta chamar /nfce/emit manualmente.
    const isAllVendaOnline = (payments as any[]).every(
      (p: any) => String(p.method || '').toLowerCase() === 'venda_online',
    );
    // TROCA PAR — quando TODAS as payments são 'vale_troca', tb pula NFC-e.
    // Justificativa fiscal: NFC-e original já cobriu o ICMS da peça devolvida;
    // a troca é substituição, não venda nova com fato gerador. Pular evita
    // rejeição SEFAZ ("tPag inválido", "vNF=0", etc).
    const isAllValeTroca = (payments as any[]).every(
      (p: any) => String(p.method || '').toLowerCase() === 'vale_troca',
    );
    // TOTAL ZERO — defesa em profundidade. Se por qualquer razão sale.total=0
    // (troca par + ajuste, desconto integral, etc), não tem como emitir NFC-e
    // com vNF=0 — SEFAZ rejeita. Skip.
    const isZeroTotal = !sale.total || sale.total < 0.01;
    const skipNfce = isAllVendaOnline || isAllValeTroca || isZeroTotal;

    // Gera STUB do XML NFC-e SÓ se houver fato gerador / NFC-e aplicável
    const nfceStub = skipNfce ? null : this.buildNfceStub(sale, finalMethod);

    const updated = await (this.prisma as any).pdvSale.update({
      where: { id: sale.id },
      data: {
        status: 'finalized',
        paymentMethod: finalMethod,
        paymentDetails: finalDetails,
        finalizedAt: new Date(),
        // 'skipped' = não foi emitida nem é pra emitir automaticamente
        // (venda online / troca par / total zero). Relatório fiscal filtra.
        nfceStatus: skipNfce ? 'skipped' : 'preview',
        nfceXml: nfceStub?.xml ?? null,
        // numero/serie/chave do stub são FAKE (timestamp) e ficam NULL: a
        // emissão real reusa nfce_number pré-existente no retry — gravar o
        // fake fez a SEFAZ autorizar nNF 408643218/462823380 (10-11/08/26).
        nfceNumber: null,
        nfceSerie: null,
        nfceChave: null,
      },
    });

    this.logger.log(
      `[pdv] Venda ${sale.id} finalizada: R$${sale.total.toFixed(2)} via ${finalMethod} (${(payments as any[]).length} pagamento(s))`,
    );

    /**
     * CARRINHO RECUPERADO SAI DA LISTA DE ABANDONO (18/08).
     *
     * A venda nasceu de um contato capturado no checkout? Então ele foi
     * RECUPERADO — e precisa parar de aparecer como pendência, senão a mesma
     * cliente é abordada de novo depois de já ter pago, e conta como PERDA no
     * funil ao mesmo tempo que conta como receita.
     *
     * Mesma marcação que o checkout do site faz (`marcarCarrinhoRecuperado` do
     * LojaOrdersService), best-effort de propósito: se falhar, a venda já está
     * fechada e o pior caso é uma linha a mais na lista — nunca travar o
     * caixa por causa de um relatório.
     */
    if ((sale as any).carrinhoRecoveryId) {
      void (this.prisma as any).checkoutRecovery
        .updateMany({
          where: { id: (sale as any).carrinhoRecoveryId, status: { not: 'converted' } },
          data: { status: 'converted', convertedAt: new Date() },
        })
        .catch((e: any) =>
          this.logger.warn(
            `[pdv] venda ${sale.id}: não consegui marcar o carrinho recuperado (${e?.message || e})`,
          ),
        );
    }

    // ── SKIP MODO TREINAMENTO ──
    // Venda marcada como treinamento NÃO grava no Wincred nem decrementa estoque
    // nem emite NFC-e nem mexe em marcado/Giga. Só vive no Postgres do FlowOps
    // como histórico do treino — não conta em relatórios financeiros.
    // UNIÃO DE SINAIS: flag da venda OU header da sessão (trainingRequest).
    // Cobre o caso grave: vendedora liga o treino com venda já aberta — a
    // venda não tinha isTraining e executava TUDO real com banner de treino.
    if ((sale as any).isTraining || input.trainingRequest) {
      if (!(sale as any).isTraining && input.trainingRequest) {
        // Marca retroativamente: não conta em relatório e o cancelamento
        // não tenta reverter estoque que nunca foi baixado.
        try {
          await (this.prisma as any).pdvSale.update({
            where: { id: sale.id },
            data: { isTraining: true },
          });
          this.logger.warn(
            `[pdv→TREINO] Venda ${sale.id} criada FORA do treino mas finalizada com sessão em treino — marcada isTraining=true retroativamente.`,
          );
        } catch { /* segue — o skip abaixo já protege o ERP */ }
      }
      this.logger.log(`[pdv→TREINO] Venda ${sale.id} é treinamento — pulando Wincred, estoque, Giga, NFC-e.`);
      return { ok: true, sale: updated, nfcePreview: null, training: true };
    }

    // ── CASHBACK DA REDE ──
    // Nasce desligado; com a chave fora, `creditarVenda` devolve null e não
    // toca em nada. O try/catch é redundante (o service já não lança) e fica
    // de propósito: nenhuma linha depois de "venda finalizada" pode derrubar
    // uma venda que já entrou no caixa.
    try {
      // Quanto desta venda foi pago COM saldo — não gera cashback de novo.
      // Soma direta pelo método: uma lista de exclusão erraria pro lado caro
      // no dia em que aparecesse uma forma de pagamento nova.
      const pagoComCashback = await (this.prisma as any).pdvSalePayment
        .findMany({ where: { saleId: sale.id, method: 'cashback' }, select: { valor: true } })
        .then((ps: any[]) => ps.reduce((t, x) => t + (Number(x.valor) || 0), 0))
        .catch(() => 0);

      const cb = await this.cashback.creditarVenda({
        saleId: sale.id,
        cpf: (sale as any).customerCpf,
        storeCode: sale.storeCode,
        total: sale.total,
        isTraining: (sale as any).isTraining,
        pagoComCashback,
      });
      if (cb) {
        this.logger.log(
          `[pdv] cashback de R$ ${cb.creditado.toFixed(2)} creditado na venda ${sale.id}` +
          `${cb.primeira ? ' (primeira compra)' : ''}`,
        );
      }
    } catch (e: any) {
      this.logger.error(`[pdv] cashback da venda ${sale.id} falhou: ${e?.message || e}`);
    }

    // ── VALE PRESENTE: ativa os vales comprados NESTA venda ──
    // Criados como 'pending' no addGiftVoucher — só valem depois que o
    // dinheiro entrou (venda finalizada). Venda cancelada nunca ativa.
    try {
      const ativados = await (this.prisma as any).pdvReturn.updateMany({
        where: { originalSaleId: sale.id, source: 'vale_presente', status: 'pending' },
        data: { status: 'completed' },
      });
      if (ativados.count > 0) {
        this.logger.log(`[pdv] ${ativados.count} vale(s) presente ativado(s) na venda ${sale.id}`);
      }
    } catch (e: any) {
      this.logger.warn(`[pdv] falha ao ativar vale presente da venda ${sale.id}: ${e?.message || e}`);
    }

    // ── PEDIDO ONLINE (flag PEDIDO_ONLINE_ROTEAMENTO, 14/08) ──
    // Venda que `vendaViraPedidoOnline` aprova vira um Order no trilho do
    // site: card verde ONLINE, roteamento (ou auto-atende na própria loja) e
    // acerto fornecedora→vendedora. A venda segue normal no caixa desta loja.
    // A régua NÃO é mais "100% venda_online" (26/08): a TROCA ONLINE fecha
    // com vale_troca + venda_online da diferença, e o every() derrubava ela
    // pro balcão — caixa fechado, estoque baixado na vendedora e nenhum card
    // (caso loja 08, R$ 739,40 pra São Sebastião, 25/08).
    //
    // ⚠️ TRAVA DE BAIXA DUPLA: com o Order criado, o finalize NÃO baixa aqui —
    // marca stockDecreasedAt ANTES de enfileirar o outbox, então o passo de
    // estoque do job vira no-op (guard idempotente do erpStepBaixarEstoque) e
    // as redes de segurança (backlog/reconcile) também pulam. Quem baixa é:
    //   - a PRÓPRIA loja vendedora, na hora, quando ela tem a peça e entrega
    //     (fechadoNaLoja — `fecharNaLojaVendedora`);
    //   - a loja que SEPARA (runAutoDebit no bipe do card), quando o pedido
    //     precisou de outra loja pra atender.
    // Nos dois casos a baixa acontece de verdade antes/junto da marcação — a
    // marca nunca é uma promessa vazia. A gravação na CAIXA do Wincred segue
    // normal. Se a criação do Order falhar, nada é marcado e o comportamento
    // legado (baixa na própria loja) fica intacto.
    let onlineOrder: {
      wcOrderNumber: string;
      autoAtendida: boolean;
      fechadoNaLoja: boolean;
      lojaEscolhida: { code: string; name: string } | null;
      storeName: string | null;
    } | null = null;
    if (vendaViraPedidoOnline(payments as any[], (sale as any).entregaTipo) && this.pedidoOnline.enabled()) {
      /**
       * A Regra A do motoboy morava aqui também (26/08 — removida). Ela media
       * o estoque da LOJA VENDEDORA mesmo quando outra loja tinha sido
       * escolhida pra entregar: Itanhaém escolhia Piracicaba na tela, passava,
       * e o fechamento recusava a venda inteira falando de Itanhaém. Hoje o
       * pedido nasce travado na loja escolhida e ela junta o que falta por
       * transferência (`routePickup`).
       */
      onlineOrder = await this.pedidoOnline.criarDoFinalize(sale);
      if (onlineOrder) {
        const agora = new Date();
        try {
          await (this.prisma as any).pdvSale.update({
            where: { id: sale.id },
            data: { stockDecreasedAt: agora },
          });
          await (this.prisma as any).pdvSaleItem.updateMany({
            where: { saleId: sale.id },
            data: { stockDecreasedAt: agora },
          });
        } catch (e: any) {
          this.logger.error(
            `[pedido-online] venda ${sale.id}: falha ao marcar stockDecreasedAt (${e?.message || e}) — RISCO de baixa dupla, conferir estoque do pedido ${onlineOrder.wcOrderNumber}`,
          );
        }
      }
    }

    // PÓS-PROCESSAMENTO ERP (Wincred + estoque) — OUTBOX por padrão.
    //
    // PDV_ERP_OUTBOX (default: ligado; '0' desliga):
    //   ligado  → só ENFILEIRA um job em erp_outbox (INSERT local, ~ms) e a
    //             resposta volta na hora. O ErpOutboxService (cron 30s) grava
    //             no Wincred com retry/backoff — Giga fora do ar NÃO trava
    //             mais a finalização; o job espera o Giga voltar.
    //   '0'     → comportamento legado: executa inline (ou fire-and-forget
    //             com PDV_FINALIZE_ASYNC=true).
    const outboxEnabled = String(process.env.PDV_ERP_OUTBOX ?? '').trim() !== '0';
    if (outboxEnabled) {
      try {
        await (this.prisma as any).erpOutbox.upsert({
          where: { kind_saleId: { kind: 'venda', saleId: sale.id } },
          create: { kind: 'venda', saleId: sale.id, payload: { finalMethod } },
          // Já existia (re-finalize raro) — mantém progresso dos sub-passos.
          update: {},
        });
        this.logger.log(`[pdv→outbox] venda ${sale.id} enfileirada pro sync ERP (caixa + estoque)`);
      } catch (e: any) {
        // Enfileirar falhou (não deveria — é o mesmo Postgres da venda).
        // Rede de segurança: dispara o caminho legado em background.
        this.logger.error(
          `[pdv→outbox] falha ao enfileirar venda ${sale.id}: ${e?.message || e} — executando sync legado em background`,
        );
        void this.postFinalizeErpSync(sale, payments as any[], finalMethod).catch((e2: any) =>
          this.logger.error(`[pdv] postFinalizeErpSync (fallback) falhou pra venda ${sale.id}: ${e2?.message || e2}`),
        );
      }
    } else {
      const finalizeAsync =
        String(process.env.PDV_FINALIZE_ASYNC ?? '').trim().toLowerCase() === 'true';
      if (finalizeAsync) {
        void this.postFinalizeErpSync(sale, payments as any[], finalMethod).catch((e: any) =>
          this.logger.error(
            `[pdv] postFinalizeErpSync (async) falhou pra venda ${sale.id}: ${e?.message || e}`,
          ),
        );
      } else {
        await this.postFinalizeErpSync(sale, payments as any[], finalMethod);
      }
    }

    // CONVÊNIO — registra a(s) compra(s) do associado no ciclo (conta no
    // limite e entra na fatura do sindicato). Idempotente por saleId+membro.
    // Treino NUNCA registra (senão entra na fatura REAL do sindicato).
    try {
      const convenioPayments = (sale as any).isTraining
        ? []
        : (payments as any[]).filter((p: any) => p.method === 'convenio');
      for (const p of convenioPayments) {
        let det: any = null;
        try { det = typeof p.details === 'string' ? JSON.parse(p.details) : p.details; } catch { /* ignora */ }
        if (!det?.convenioId || !det?.membroId) continue;
        await this.convenios.registrarCompra({
          convenioId: String(det.convenioId),
          membroId: String(det.membroId),
          storeCode: String((sale as any).storeCode || ''),
          saleId: sale.id,
          valorCents: Math.round(Number(p.valor) * 100),
        });
      }
    } catch (e: any) {
      this.logger.error(`[pdv] falha ao registrar compra de convênio da venda ${sale.id}: ${e?.message || e}`);
    }

    // VALE-TROCA — marca como USED todo pdvReturn cujo creditoCode foi usado
    // como pagamento nessa venda. Idempotente: se já tava 'used', segue.
    try {
      const valeTrocaPayments = (payments as any[]).filter(
        (p: any) => p.method === 'vale_troca',
      );
      for (const p of valeTrocaPayments) {
        let code: string | null = null;
        try {
          const det = typeof p.details === 'string' ? JSON.parse(p.details) : p.details;
          code = String(det?.creditoCode || '').trim().toUpperCase() || null;
        } catch { /* ignora */ }
        if (!code) continue;
        let ret = await (this.prisma as any).pdvReturn.findUnique({
          where: { creditoCode: code },
        });

        /**
         * VALE DO SITE (item 85): não está em `pdv_returns`, está em
         * `site_cupons`. Dar a baixa AQUI é o que impede o gasto duplo — o
         * mesmo contador `usos` que o checkout do site incrementa. Sem isso a
         * cliente pagaria na loja e o código continuaria válido no site.
         *
         * ⚠️ Janela conhecida: entre o `addPayment` e este finalize o vale
         * ainda conta como não usado pro site. Um checkout do site fechando
         * EXATAMENTE nesse intervalo, com o mesmo código nominal, gastaria
         * duas vezes. Não seguramos o vale no `addPayment` de propósito: esta
         * tela cria dezenas de vendas abandonadas por dia (nenhuma finaliza),
         * e a reserva deixaria crédito de cliente travado sem ninguém saber.
         * Crédito preso todo dia é pior que uma corrida que exige a mesma
         * pessoa comprando nos dois canais no mesmo minuto.
         */
        if (!ret) {
          let cupom: any = null;
          try {
            cupom = await (this.prisma as any).siteCupom.findUnique({ where: { code } });
          } catch { cupom = null; }
          if (cupom && cupom.origem === 'troca') {
            if (cupom.usadoPdvSaleId === sale.id) continue; // idempotente
            await (this.prisma as any).siteCupom.update({
              where: { code },
              data: {
                usos: { increment: 1 },
                // Vale é uso único: desligar é o que some com ele da lista de
                // cupons ativos do site no mesmo instante.
                ativo: false,
                usadoPdvSaleId: sale.id,
                usadoAt: new Date(),
              },
            });
            this.logger.log(`[pdv] vale do SITE ${code} baixado na venda ${sale.id}`);
            // Segue pro trecho do residual com os dados que ele precisa. A
            // LOJA é a da venda: o vale veio do site e não tem loja de origem.
            ret = {
              __site: true,
              valorTotal: Number(cupom.valor) || 0,
              storeCode: sale.storeCode,
              storeName: sale.storeName || sale.storeCode,
              customerCpf: String(cupom.cpf || '') || (sale as any).customerCpf || null,
              customerName: (sale as any).customerName || null,
              isTraining: !!(sale as any).isTraining,
              originalSaleNumber: null,
            };
          }
        }

        if (!ret) {
          this.logger.warn(`[pdv] vale-troca ${code} não achado pra marcar como usado`);
          continue;
        }
        if (!(ret as any).__site) {
          if (ret.status === 'used') continue; // idempotente
          await (this.prisma as any).pdvReturn.update({
            where: { id: ret.id },
            data: {
              status: 'used',
              creditoUsadoEm: sale.id,
              creditoUsadoAt: new Date(),
            },
          });
          this.logger.log(`[pdv] vale-troca ${code} marcado como USED na venda ${sale.id}`);
        }

        // FIX uso PARCIAL: se o vale cobriu MENOS que o valor total dele, gera
        // automaticamente um vale RESIDUAL com a diferença pra cliente NÃO
        // perder o saldo. Idempotente: pula se já existe residual pra esta
        // venda (cobre também o caso do botão manual "Gerar vale do saldo",
        // cujo motivo também contém "residual") → nunca duplica crédito.
        try {
          const usado = Number(p.valor) || 0;
          const totalVale = Number(ret.valorTotal) || 0;
          const sobra = Math.round((totalVale - usado) * 100) / 100;
          if (sobra > 0.01) {
            const jaTemResidual = await (this.prisma as any).pdvReturn.findFirst({
              where: {
                originalSaleId: sale.id,
                modo: 'credito',
                status: { not: 'cancelled' },
                motivo: { contains: 'residual', mode: 'insensitive' },
              },
              select: { id: true },
            });
            if (!jaTemResidual) {
              const novoCode = `TROCA-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
              await (this.prisma as any).pdvReturn.create({
                data: {
                  originalSaleId: sale.id,
                  originalSaleNumber: (ret as any).originalSaleNumber || null,
                  storeCode: (ret as any).storeCode,
                  storeName: (ret as any).storeName,
                  cashSessionId: null,
                  modo: 'credito',
                  valorTotal: sobra,
                  status: 'completed',
                  customerCpf: (ret as any).customerCpf || null,
                  customerName: (ret as any).customerName || null,
                  creditoCode: novoCode,
                  creditoValidade: new Date(Date.now() + 90 * 86400_000),
                  isTraining: !!(ret as any).isTraining,
                  motivo: `Saldo residual do vale ${code} (uso parcial na venda ${sale.id})`,
                },
              });
              this.logger.log(
                `[pdv] vale RESIDUAL automático ${novoCode} R$${sobra.toFixed(2)} (sobra do ${code})`,
              );
            }
          }
        } catch (e2: any) {
          this.logger.warn(`[pdv] falha ao gerar vale residual do ${code}: ${e2?.message || e2}`);
        }
      }
    } catch (e: any) {
      this.logger.warn(`[pdv] erro ao marcar vale-troca como usado: ${e?.message || e}`);
    }

    // ── ATUALIZA CRM (Customer) ──────────────────────────────────────────
    // Fase 4 da captura PDV: ao finalizar venda real, soma LTV/orderCount
    // do cliente no Customer. Pula treinamento e vendas sem CPF.
    if (sale.customerCpf && !(sale as any).isTraining) {
      try {
        await this._atualizarCustomerAposVenda(updated);
      } catch (e: any) {
        this.logger.warn(`[pdv→CRM] falha ao atualizar Customer: ${e?.message || e}`);
      }
    }

    return { ok: true, sale: updated, nfcePreview: nfceStub, onlineOrder };
  }

  /**
   * PÓS-PROCESSAMENTO ERP do finalize(): gravação da venda no Wincred
   * (tabela `caixa`) + baixa de estoque + marcação de stockDecreasedAt.
   *
   * Extraído do finalize() pra permitir execução assíncrona via flag
   * PDV_FINALIZE_ASYNC (fire-and-forget). Erros aqui NUNCA bloqueiam a venda
   * — o Postgres do flowops é a fonte da verdade; cada bloco tem try/catch
   * próprio que só loga warning (mesmo comportamento de quando era inline).
   *
   * IMPORTANTE: recebe tudo por parâmetro (sale/payments/finalMethod) — não
   * depende de estado capturado do finalize, pra ser seguro rodar destacado.
   */
  private async postFinalizeErpSync(
    sale: any,
    payments: any[],
    finalMethod: string,
  ): Promise<void> {
    // Caminho LEGADO (PDV_ERP_OUTBOX=0) — executa os dois passos em sequência,
    // engolindo erro com warning (comportamento histórico).
    const caixa = await this.erpStepGravarCaixa(sale, payments, finalMethod);
    if (!caixa.ok) {
      this.logger.warn(
        `[pdv→wincred] Venda ${sale.id} NÃO gravada no Wincred: ${caixa.error}. Venda no flowops segue OK.`,
      );
    }
    const estoque = await this.erpStepBaixarEstoque(sale);
    if (!estoque.ok) {
      this.logger.warn(
        `[pdv→estoque] Venda ${sale.id}: falha na baixa de estoque — ${estoque.error}. Venda no flowops segue OK.`,
      );
    }
    const marcados = await this.erpStepFecharMarcados(sale);
    if (!marcados.ok) {
      this.logger.warn(
        `[pdv→marcados] Venda ${sale.id}: falha ao fechar marcados puxados — ${marcados.error}.`,
      );
    }
  }

  /**
   * PASSO 3 do sync ERP: fecha os MARCADOS PUXADOS pra essa venda.
   *
   * 100% FLOW, SEM GIGA (07/08, regra do dono: "nunca marque ou puxe nada do
   * Giga"). `sale.marcadosRegistros` guarda `Marcado.id` nativos (nome do
   * campo é histórico — o conteúdo deixou de ser REGISTRO do Giga em 07/08,
   * junto com `puxarParaVenda`). Fechar é só um `UPDATE status='fechado'`;
   * não existe mais DELETE no Giga tentado aqui, nem fila de retry pra isso.
   *
   * Histórico do bug que isto substitui: até 07/08 o fechamento nativo
   * morava DENTRO do bloco que escrevia no Giga — com `ERP_WRITE_ENABLED`
   * desligado (ou o DELETE falhando), a função retornava sucesso SEM NUNCA
   * fechar no Flow (caso Limeira: venda a crediário finalizada, peça
   * marcada pra sempre). Depois, ainda tentava o Giga como "réplica opcional"
   * — essa parte também saiu agora: não sobra nenhum motivo pra tocar Giga
   * aqui.
   */
  async erpStepFecharMarcados(sale: any): Promise<{ ok: boolean; error?: string }> {
    const ids = String(sale?.marcadosRegistros || '')
      .split(',')
      .map((s: string) => s.trim())
      .filter(Boolean);
    if (!ids.length) return { ok: true };

    try {
      const r = await (this.prisma as any).marcado.updateMany({
        where: { id: { in: ids }, status: { in: ['ativo', 'puxado'] } },
        data: { status: 'fechado', saleId: sale.id, fechadoAt: new Date() },
      });
      this.logger.log(`[pdv→marcados] Venda ${sale.id}: ${r.count} marcado(s) fechado(s) no Flow.`);
      return { ok: true };
    } catch (e: any) {
      // Isto é o dado que a tela lê — se não gravar, a venda tem que
      // reconhecer o problema, não fingir sucesso.
      return { ok: false, error: `Flow: ${e?.message || e}` };
    }
  }

  /**
   * PASSO 1 do sync ERP: réplica da venda num ERP externo.
   *
   * ⚠️ Não roda em produção desde 27/08/2026: o outbox só chega neste passo com
   * `ERP_REPLICA_GIGA=1` (ver common/replica-giga.ts), e o servidor do ERP foi
   * desligado. A venda vale em `pdv_sale`, no Postgres do Flow. Fica no código
   * porque o passo 2 do mesmo job — a BAIXA DE ESTOQUE — é do Flow e continua
   * rodando sempre.
   */
  async erpStepGravarCaixa(
    sale: any,
    payments: any[],
    finalMethod: string,
  ): Promise<{ ok: boolean; mode?: string; error?: string }> {
    try {
      // ⚡ Rateia o sale.desconto (desconto GERAL via F2) proporcionalmente
      // entre os items — sem isso o Wincred gravava valor SEM o desconto
      // geral, distorcendo o fechamento de caixa.
      const saleItems = (sale.items || []) as any[];
      const descontoGeral = Number(sale.desconto) || 0;
      const baseRateio = saleItems
        .filter((it: any) => (Number(it.precoUnit) || 0) > 0)
        .reduce((s, it: any) => s + (Number(it.precoUnit) || 0) * (Number(it.qty) || 1), 0);
      const result = await this.erp.gravarVendaPdv({
        storeCode: sale.storeCode,
        items: saleItems.map((it: any) => {
          const valorUnit = Number(it.precoUnit) || 0;
          const qty = Number(it.qty) || 1;
          const descontoItem = Number(it.desconto) || 0;
          const bruto = valorUnit * qty;
          let descontoRateado = 0;
          if (descontoGeral > 0 && baseRateio > 0 && bruto > 0) {
            descontoRateado = Math.round((descontoGeral * (bruto / baseRateio)) * 100) / 100;
          }
          return {
            sku: String(it.sku || it.ean || ''),
            qty,
            valorUnit,
            desconto: descontoItem + descontoRateado,
            descricao: String(it.descricao || ''),
            tributo: it.cfop ? String(it.cfop).slice(0, 4) : undefined,
          };
        }),
        // Pagamentos: usa array payments (após split) ou fallback pro paymentMethod legado.
        // Quando método é credito/debito genérico, extrai a bandeira do details
        // (ex: method='credito' + details.bandeira='MASTERCARD' → mapeia como MASTERCARD).
        pagamentos: payments.length > 0
          ? payments.map((p: any) => {
              let metodo = String(p.method || '');
              const generico = metodo === 'credito' || metodo === 'debito' || metodo === 'cartao';
              if (generico && p.details) {
                try {
                  const det = typeof p.details === 'string' ? JSON.parse(p.details) : p.details;
                  if (det?.bandeira) {
                    metodo = String(det.bandeira); // MASTERCARD, VISA, ELO etc.
                  }
                } catch { /* ignora details inválido */ }
              }
              return { metodo, valor: Number(p.valor) || 0 };
            })
          : [{ metodo: finalMethod, valor: sale.total }],
        clienteCode: 0,
        clienteCpf: sale.customerCpf || undefined,
        nomeCliente: sale.customerName || undefined,
        // Vendedora pra comissão (Seller) tem prioridade. Senão, usa operador
        // (vendedorName = quem digitou). lookup é automático no erp.service.
        vendedorName: sale.sellerName || sale.vendedorName || undefined,
        operadorName: sale.vendedorName || undefined,
        obsPedido: `flowops-${sale.id.slice(0, 8)}`,
      });
      if (!result.ok) {
        return { ok: false, mode: result.mode, error: result.error || 'gravarVendaPdv retornou ok=false' };
      }
      if (result.mode === 'shadow') {
        this.logger.warn(
          `[pdv→erp] Venda ${sale.id}: nada replicado — não existe mais ERP externo. A venda vale no Flow.`,
        );
        return { ok: true, mode: 'shadow' };
      }
      this.logger.log(
        `[pdv→wincred REAL] Venda ${sale.id} → caixa NUMERO=${result.numero} (${result.registros?.length} registros)`,
      );
      return { ok: true, mode: 'real' };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  /**
   * Um item baixa estoque no ERP? Exclui SÓ o que não é produto de catálogo:
   *   - sku vazio
   *   - sku 'MANUAL-...' e ref 'MANUAL' → linha avulsa (vale presente, peça sem
   *     cadastro, ajuste manual) — não existe no estoque.
   *   - ref/promoTag 'MARCADO' → item "provar em casa", estoque já tratado.
   *
   * IMPORTANTE (16/07): NÃO excluir por promoTag==='MANUAL'. Produto real que
   * recebeu desconto manual por item ganha promoTag='MANUAL' (pra fugir do
   * applyAutoDiscounts) mas TEM sku/ref reais e PRECISA baixar estoque. O filtro
   * antigo pulava esses → estoque fantasma (ex: casaco 700961/46 em São José,
   * vendido 14/07 e ainda em estoque). Como a venda marcava stockDecreasedAt
   * mesmo assim, o reconcile normal nunca achava.
   */
  private isStockEligibleItem(it: any): boolean {
    const sku = String(it?.sku || '').trim();
    if (!sku) return false;
    if (sku.startsWith('MANUAL-')) return false;
    if (it?.ref === 'MANUAL') return false;
    if (it?.ref === 'MARCADO') return false;
    if (it?.promoTag === 'MARCADO') return false;
    if (it?.ref === 'FRETE') return false; // frete não é peça — sem estoque
    return true;
  }

  /** Item real (sku/ref de catálogo) que só virou MANUAL por desconto manual. */
  private isManualPricedRealItem(it: any): boolean {
    return it?.promoTag === 'MANUAL' && this.isStockEligibleItem(it);
  }

  /**
   * BAIXA DE ESTOQUE DA VENDA — no Postgres do Flow (`decreaseStock`).
   *
   * PULA items MANUAL/MARCADO. allowNegative + skipNotFound (divergências não
   * bloqueiam). Marca sale.stockDecreasedAt no sucesso — mesma flag usada pelo
   * reconcileStockBacklog, então o backlog continua funcionando como rede de
   * segurança. Idempotente: se stockDecreasedAt já está marcado, não repete.
   *
   * ⚠️ PENDÊNCIA CONHECIDA: só confere `r.success`, e `decreaseStock` devolve
   * true mesmo quando um item falhou (o erro por item vira log e o item fica
   * de fora do `applied`). O certo é comparar `applied` com os itens pedidos
   * antes de carimbar `stockDecreasedAt` — hoje o guard de idempotência faz o
   * retry do outbox virar no-op depois do carimbo.
   */
  async erpStepBaixarEstoque(
    sale: any,
  ): Promise<{ ok: boolean; skippedWriteDisabled?: boolean; error?: string }> {
    try {
      // Guard de idempotência — retry do outbox nunca baixa estoque 2x.
      const fresh = await (this.prisma as any).pdvSale.findUnique({
        where: { id: sale.id },
        select: { stockDecreasedAt: true },
      });
      if (fresh?.stockDecreasedAt) return { ok: true };

      // A baixa é NO FLOW (decreaseStock é flow-primeiro) — ERP_WRITE_ENABLED
      // governa a escrita no Giga. Com a réplica desligada a flag não segura
      // mais nada: segurar aqui fazia a loja vender sem baixar peça em lugar
      // nenhum. Ver common/replica-giga.ts.
      if (escritaGigaBloqueada(this.erp.isWriteEnabled)) {
        this.logger.warn(
          `[pdv→estoque] Venda ${sale.id}: ERP_WRITE_ENABLED=false — estoque NAO baixado no Flow.`,
        );
        // Sem permissão de escrita não adianta re-tentar — o reconcile pega
        // depois (stockDecreasedAt continua null).
        return { ok: true, skippedWriteDisabled: true };
      }

      const saleItems = (sale.items || []) as any[];
      // Itens que BAIXAM estoque. NOTA (16/07): NÃO filtrar por
      // promoTag==='MANUAL' — isso pulava produto REAL que só recebeu desconto
      // manual por item (sku/ref reais), deixando estoque fantasma. O item
      // avulso de verdade (vale presente / sem cadastro) já é excluído pelo
      // sku 'MANUAL-...' e ref 'MANUAL'. Ver isStockEligibleItem().
      const eligible = saleItems.filter((it: any) => this.isStockEligibleItem(it));
      const stockItems = eligible.map((it: any) => ({
        sku: String(it.sku || '').trim(),
        qty: Math.max(1, Number(it.qty) || 1),
        storeCode: sale.storeCode,
      }));

      if (stockItems.length === 0) {
        try {
          await (this.prisma as any).pdvSale.update({
            where: { id: sale.id },
            data: { stockDecreasedAt: new Date() },
          });
        } catch { /* segue */ }
        return { ok: true };
      }

      const r = await this.erp.decreaseStock(stockItems, {
        allowNegative: true,
        skipNotFound: true,
      });
      if (!r.success) {
        return {
          ok: false,
          error: `${r.error || 'falha desconhecida'} · items: ${stockItems.map((i) => i.sku).join(',')}`,
        };
      }
      this.logger.log(
        `[pdv→estoque] Venda ${sale.id}: ${r.applied.length} item(s) baixado(s) no Flow ` +
        `(loja ${sale.storeCode}) em ${r.attempts || 1} tentativa(s).`,
      );
      try {
        const nowStamp = new Date();
        await (this.prisma as any).pdvSale.update({
          where: { id: sale.id },
          data: { stockDecreasedAt: nowStamp },
        });
        // Marca a flag POR ITEM nos que baixaram — o backfill de manuais
        // (reconcileManualStockBacklog) usa isso pra não re-baixar.
        const ids = eligible.map((it: any) => it.id).filter(Boolean);
        if (ids.length > 0) {
          await (this.prisma as any).pdvSaleItem.updateMany({
            where: { id: { in: ids } },
            data: { stockDecreasedAt: nowStamp },
          });
        }
      } catch { /* segue */ }
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  /**
   * GERAR PEDIDO ONLINE de uma venda JÁ FINALIZADA que ficou sem ele (17/08).
   *
   * Caso Audrey Baldin: link Pagar.me pago, cron fechou a venda como
   * 'credito' → o finalize não viu venda online → sem Order ON-, sem card,
   * estoque baixado na loja vendedora (13/SITE, que não tem estoque). A
   * cliente pagou e ninguém separa. Este é o botão de resgate: roda o MESMO
   * `criarDoFinalize` (roteamento, card, acerto) e, se o outbox já tinha
   * baixado o estoque na loja vendedora, DEVOLVE lá — quem baixa é a loja
   * que separa, no bipe do card (mesma trava do finalize online).
   *
   * Idempotente: venda que já tem Order 'pdv_online' apontando pra ela devolve
   * o número existente sem criar outro.
   */
  async gerarPedidoOnlineDeVendaFinalizada(
    saleId: string,
    actor?: string,
    dados?: {
      nome?: string; cep?: string; endereco?: string; numero?: string; complemento?: string;
      bairro?: string; cidade?: string; uf?: string; entregaTipo?: string;
      /** LOJA QUE ATENDE a retirada/motoboy (23/12). Vazio = a própria vendedora. */
      entregaStoreCode?: string | null;
      /** PEDIDO PARCIAL (16/11): só estas linhas da venda viram pedido. Vazio = todas. */
      itemIds?: string[];
    },
  ) {
    let sale = await this.getSale(saleId);
    if (sale.status !== 'finalized') {
      throw new BadRequestException(`Venda está ${sale.status} — só venda finalizada vira pedido online`);
    }
    if ((sale as any).isTraining) throw new BadRequestException('Venda de treinamento não vira pedido');

    // Idempotência ANTES de tudo: venda que já tem pedido devolve o número e
    // não é tocada (nem endereço, nem entrega — o pedido já nasceu com os dele).
    const existente = await (this.prisma as any).order.findFirst({
      where: { source: 'pdv_online', checkoutInfo: { contains: `"pdvSaleId":"${sale.id}"` } },
      select: { wcOrderNumber: true, status: true },
    });
    if (existente) {
      return { ok: true, jaExistia: true, wcOrderNumber: existente.wcOrderNumber, status: existente.status };
    }

    // Venda fechada sem CEP/entrega (caso Sandra Micheli, 17/08): a tela manda
    // os dados junto e a gente completa a venda ANTES de rotear — não existe
    // outra tela que edite endereço de venda finalizada, e o setEntrega recusa
    // venda que não está aberta.
    const upd: any = {};
    if (dados && Object.keys(dados).length) {
      const limpo = (v?: string, max = 120) => String(v ?? '').trim().slice(0, max) || null;
      if (dados.nome !== undefined && limpo(dados.nome)) upd.customerName = limpo(dados.nome);
      if (dados.cep !== undefined) upd.customerCep = String(dados.cep).replace(/\D/g, '') || null;
      if (dados.endereco !== undefined) upd.customerEndereco = limpo(dados.endereco);
      if (dados.numero !== undefined) upd.customerNumero = limpo(dados.numero, 20);
      if (dados.complemento !== undefined) upd.customerComplemento = limpo(dados.complemento, 80);
      if (dados.bairro !== undefined) upd.customerBairro = limpo(dados.bairro, 80);
      if (dados.cidade !== undefined) upd.customerCidade = limpo(dados.cidade, 80);
      if (dados.uf !== undefined) upd.customerUf = limpo(dados.uf, 2)?.toUpperCase() ?? null;
      if (dados.entregaTipo !== undefined) {
        const tipo = String(dados.entregaTipo || '').trim().toLowerCase();
        if (!(PdvService.ENTREGA_TIPOS as readonly string[]).includes(tipo)) {
          throw new BadRequestException(`Forma de entrega inválida (use ${PdvService.ENTREGA_TIPOS.join(', ')})`);
        }
        upd.entregaTipo = tipo;
      }
      /**
       * QUEM ATENDE (23/12, LP-003020). O resgate só sabia "retira na loja
       * vendedora" — e a venda que mais precisa dele é a da loja-canal, que
       * não tem balcão: o pedido nasceria "retira na loja 13". Mesma validação
       * do caixa (`resolverLojaQueAtende`): loja inexistente/inativa é recusa,
       * PAC/SEDEX zeram o campo.
       */
      if (dados.entregaStoreCode !== undefined || upd.entregaTipo) {
        const tipoFinal = String(upd.entregaTipo ?? (sale as any).entregaTipo ?? '');
        upd.entregaStoreCode = await this.resolverLojaQueAtende(
          tipoFinal,
          sale.storeCode,
          dados.entregaStoreCode !== undefined ? dados.entregaStoreCode : (sale as any).entregaStoreCode,
        );
      }
    }

    // Loja-canal não tem balcão nem moto: retirada/motoboy "nela mesma" criaria
    // um pedido que loja nenhuma enxerga como seu. Confere o que a venda VAI
    // ter (o que chegou agora por cima do que já estava) e recusa ANTES de
    // gravar — venda finalizada não fica com meia entrega.
    {
      const tipo = String(upd.entregaTipo ?? (sale as any).entregaTipo ?? '').toLowerCase();
      const loja = 'entregaStoreCode' in upd ? upd.entregaStoreCode : (sale as any).entregaStoreCode;
      if (ehLojaCanal(sale.storeCode) && (tipo === 'retirada' || tipo === 'motoboy') && !String(loja || '').trim()) {
        throw new BadRequestException(
          tipo === 'retirada'
            ? 'A loja SITE não tem balcão — escolha em qual loja a cliente retira.'
            : 'A loja SITE não tem moto — escolha qual loja manda o motoboy.',
        );
      }
    }
    if (Object.keys(upd).length) {
      await (this.prisma as any).pdvSale.update({ where: { id: sale.id }, data: upd });
      sale = await this.getSale(saleId);
    }

    if (!this.pedidoOnline.enabled()) {
      throw new BadRequestException('Roteamento de pedido online desligado (PEDIDO_ONLINE_ROTEAMENTO)');
    }

    // PEÇAS ESCOLHIDAS (16/11, ordem do dono): "às vezes é somente peças
    // selecionadas que irão sair de outra loja para entrega". A régua
    // (`common/pedido-online-parcial.ts`) recusa id de outra venda e linha
    // que não é peça — recusa INTEIRA, nunca "gera o que deu".
    const itemIds = Array.isArray(dados?.itemIds)
      ? dados!.itemIds!.map((v) => String(v ?? '').trim()).filter(Boolean)
      : [];
    const selecao = selecionarPecasDoPedido((sale.items || []) as any[], itemIds, Number(sale.total));
    if (!selecao.ok) throw new BadRequestException(selecao.erro);

    const onlineOrder = await this.pedidoOnline.criarDoFinalize(sale, { itemIds: selecao.parcial ? itemIds : null });
    if (!onlineOrder) {
      throw new BadRequestException(
        'Não consegui gerar o pedido — veja o log [pedido-online] (motivos comuns: venda sem CEP e não é retirada, loja não cadastrada, só frete/manual)',
      );
    }

    // Estoque: o finalize normal marca stockDecreasedAt ANTES do outbox e o
    // job não baixa. Aqui o job JÁ baixou na loja vendedora — devolve o que
    // baixou, senão a peça some duas vezes (uma na 13, outra na loja do card).
    let estoqueDevolvido = 0;
    // Parcial: devolve SÓ o que viaja. A peça que ficou fora já saiu na sacola
    // da cliente (ou sai da própria vendedora) — devolver ela ao estoque seria
    // a família do estorno que devolvia a peça NOVA (11/09).
    const noPedido = new Set(selecao.pecas.map((it: any) => String(it.id)));
    const jaBaixou = (sale.items || []).filter(
      (it: any) => it.stockDecreasedAt && this.isStockEligibleItem(it) && noPedido.has(String(it.id)),
    );
    if (jaBaixou.length) {
      try {
        const r = await this.erp.increaseStockAsync(
          jaBaixou.map((it: any) => ({
            sku: String(it.sku || '').trim(),
            qty: Math.max(1, Number(it.qty) || 1),
            storeCode: sale.storeCode,
          })),
        );
        estoqueDevolvido = r.applied?.length ?? 0;
      } catch (e: any) {
        this.logger.error(
          `[pedido-online] venda ${sale.id}: pedido ${onlineOrder.wcOrderNumber} criado mas NÃO devolvi o estoque da loja ${sale.storeCode}: ${e?.message || e} — conferir na mão`,
        );
      }
    }
    // Marca como no finalize online — reconcile/backlog não voltam a baixar.
    const agora = new Date();
    await (this.prisma as any).pdvSale.update({ where: { id: sale.id }, data: { stockDecreasedAt: agora } }).catch(() => {});
    await (this.prisma as any).pdvSaleItem.updateMany({ where: { saleId: sale.id }, data: { stockDecreasedAt: agora } }).catch(() => {});

    this.logger.log(
      `[pedido-online] venda ${sale.id} → pedido ${onlineOrder.wcOrderNumber} gerado a posteriori por ${actor || 'admin'} ` +
        `(auto-atendida=${onlineOrder.autoAtendida}, estoque devolvido na ${sale.storeCode}: ${estoqueDevolvido} item(ns))` +
        (selecao.parcial ? ` · PARCIAL ${selecao.pecasNoPedido}/${selecao.pecasDaVenda} peças` : ''),
    );
    return { ok: true, jaExistia: false, ...onlineOrder, estoqueDevolvido };
  }

  /**
   * Atualiza o Customer (CRM) após uma venda finalizada com CPF.
   *
   * Comportamento:
   *  1. Busca Customer por CPF (com e sem formatação)
   *  2. Se não existe, cria com originStoreId = loja da venda
   *  3. Se existe, atualiza:
   *      - orderCount += 1
   *      - ltvCents += sale.total
   *      - lastOrderAt = now
   *      - ticketMedio = ltv / orderCount
   *      - vipTier recalculado conforme régua oficial
   *
   * Tier: bronze<500 / prata 500-1500 / ouro 1500-5000 / diamante 5000+
   *
   * Skip: vendas de treinamento, sem CPF, ou total<=0.
   */
  private async _atualizarCustomerAposVenda(sale: any): Promise<void> {
    const cpfDigits = String(sale.customerCpf || '').replace(/\D/g, '');
    if (cpfDigits.length !== 11) return;
    const totalCents = Math.round(Number(sale.total || 0) * 100);
    if (totalCents <= 0) return;

    // CPF formatado padrão FlowOps (123.456.789-01)
    const cpfFmt = `${cpfDigits.slice(0, 3)}.${cpfDigits.slice(3, 6)}.${cpfDigits.slice(6, 9)}-${cpfDigits.slice(9)}`;

    const existing = await (this.prisma as any).customer.findFirst({
      where: { OR: [{ cpf: cpfDigits }, { cpf: cpfFmt }] },
      select: {
        id: true, ltvCents: true, orderCount: true, vipTier: true,
        tierEnteredAt: true, originStoreId: true, originSource: true,
      },
    });

    // Helper: calcula tier conforme régua oficial
    const calcTier = (ltvCents: bigint | number): string => {
      const reais = Number(ltvCents) / 100;
      if (reais < 500) return 'bronze';
      if (reais < 1500) return 'prata';
      if (reais < 5000) return 'ouro';
      return 'diamante';
    };

    if (!existing) {
      // Cliente NOVO — cria no CRM com 1ª compra + tier conforme régua
      // originStoreId = loja da venda (vendedora cadastrou no PDV)
      const store = sale.storeCode
        ? await (this.prisma as any).store.findUnique({ where: { code: sale.storeCode } })
        : null;
      const novoTier = calcTier(totalCents);
      await (this.prisma as any).customer.create({
        data: {
          cpf: cpfFmt,
          name: sale.customerName || null,
          email: sale.customerEmail?.toLowerCase()?.trim() || null,
          whatsapp: String(sale.customerPhone || '').replace(/\D/g, '') || null,
          originSource: 'pdv',
          originStoreId: store?.id || null,
          ltvCents: BigInt(totalCents),
          orderCount: 1,
          lastOrderAt: new Date(),
          ticketMedioCents: totalCents,
          vipTier: novoTier,
          tierEnteredAt: new Date(),
          active: true,
          cashbackBalance: { create: {} },
        },
      });
      this.logger.log(`[pdv→CRM] Cliente NOVO criado: ${cpfFmt} · LTV inicial R$${(totalCents/100).toFixed(2)} · ${novoTier}`);
      return;
    }

    // Cliente EXISTENTE — soma venda no LTV/orderCount e recalcula tier
    const novoLtv = BigInt(existing.ltvCents || 0) + BigInt(totalCents);
    const novoCount = (existing.orderCount || 0) + 1;
    const novoTier = calcTier(novoLtv);
    const tierMudou = novoTier !== existing.vipTier;

    await (this.prisma as any).customer.update({
      where: { id: existing.id },
      data: {
        ltvCents: novoLtv,
        orderCount: novoCount,
        lastOrderAt: new Date(),
        ticketMedioCents: Math.round(Number(novoLtv) / novoCount),
        vipTier: novoTier,
        ...(tierMudou ? { tierEnteredAt: new Date() } : {}),
      },
    });
    this.logger.log(
      `[pdv→CRM] Cliente ${existing.id}: +R$${(totalCents/100).toFixed(2)} ` +
      `→ LTV R$${(Number(novoLtv)/100).toFixed(2)} (${novoCount}x) ${tierMudou ? `· tier ${existing.vipTier} → ${novoTier}` : ''}`,
    );
  }

  /**
   * FECHA UMA VENDA CUJO PIX JÁ FOI PAGO (chamado pelo reconciliador, 07/08).
   *
   * Caso real: venda de R$119,90 em Sorocaba paga às 13:03 e presa como
   * "open" por horas, com o dinheiro já na conta — só apareceu porque a loja
   * avisou. A confirmação dependia 100% do POLLING no navegador da vendedora;
   * se a aba fechasse entre o cliente pagar e a tela confirmar, ninguém mais
   * fechava aquela venda.
   *
   * ⚠️ NÃO é chamado pelo webhook. A tentativa de ligar webhook → PDV criou
   * um ciclo de módulos (Pagbank→Pdv→Crediarios→Pagbank) que impediu o
   * backend de SUBIR — derrubou a operação inteira em 07/08. Quem chama isto
   * é o `PixPagbankReconcileService`, que mora aqui dentro do PdvModule e lê
   * a tabela do PagBank direto pelo Prisma: zero dependência nova entre
   * módulos, zero risco na inicialização.
   *
   * Idempotente (não duplica pagamento com o mesmo `pagbankOrderId`) e nunca
   * lança — falha aqui não pode derrubar o ciclo do reconciliador.
   */
  /** Último motivo de falha do retry de finalize por venda — só pra não
   *  logar o MESMO "caixa fechado" a cada 30s a noite inteira. */
  private readonly reconcileRetryFalhas = new Map<string, string>();

  async confirmPixPagoSeVendaAberta(input: {
    saleId: string;
    pagbankOrderId: string;
    valor: number;
  }): Promise<{ handled: boolean; reason?: string }> {
    try {
      const sale = await (this.prisma as any).pdvSale.findUnique({
        where: { id: input.saleId },
        select: { id: true, status: true, total: true, entregaTipo: true },
      });
      // saleId da tabela do PagBank também é usado por baixa de crediário —
      // se não é uma venda de PDV, não é problema nosso: ignora em silêncio.
      if (!sale) return { handled: false, reason: 'nao_e_venda_pdv' };
      if (sale.status !== 'open') return { handled: false, reason: `venda_ja_${sale.status}` };

      const existentes = await (this.prisma as any).pdvSalePayment.findMany({
        where: { saleId: sale.id },
        select: { valor: true, details: true },
      });
      const jaRegistrado = (existentes as any[]).some((p: any) => {
        try {
          const det = JSON.parse(p.details || '{}');
          // venda online grava o id da order em pixTxid E pagbankOrderId
          return det?.pixTxid === input.pagbankOrderId
            || det?.pagbankOrderId === input.pagbankOrderId;
        } catch {
          return false;
        }
      });
      if (jaRegistrado) {
        // ── RETRY DE FINALIZE (caso venda online PagBank, 11/08) ──
        // O pagamento já está na venda mas ela AINDA está aberta. Dois jeitos
        // de chegar aqui:
        //   1. a vendedora registrou o pagamento `venda_online` (com o
        //      pixTxid do PagBank) e não concluiu o popup — natural, a
        //      cliente ainda nem tinha pago;
        //   2. o PRÓPRIO cron registrou o pagamento num ciclo anterior e o
        //      finalize falhou (caixa fechado à noite — o horário em que
        //      cliente de venda online mais paga).
        // O comportamento antigo era desistir pra sempre ("pagamento_ja_
        // registrado") — a venda ficava aberta com o dinheiro na conta até
        // alguém notar. Agora: se o pago cobre o total, tenta fechar DE NOVO
        // a cada ciclo — quando o caixa abrir de manhã, fecha sozinha.
        // Split incompleto (PIX é só parte do total) segue em silêncio:
        // a vendedora fecha o restante na tela.
        const jaPago = (existentes as any[]).reduce(
          (s: number, p: any) => s + Number(p.valor || 0), 0,
        );
        if (jaPago < Number(sale.total) - 0.01) {
          return { handled: false, reason: 'pagamento_ja_registrado_split_incompleto' };
        }
        try {
          await this.finalize({ saleId: sale.id });
          this.reconcileRetryFalhas.delete(sale.id);
          this.logger.log(
            `[pdv] reconciliador fechou a venda ${sale.id} no RETRY ` +
              `(PagBank ${input.pagbankOrderId} — pagamento já estava registrado)`,
          );
          return { handled: true };
        } catch (e: any) {
          // Loga só quando o MOTIVO muda (senão enche o log a cada 30s com
          // "caixa fechado" a noite inteira). Quando o motivo se resolve
          // (caixa abre), o finalize passa e a entrada sai do Map.
          const msg = String(e?.message || e);
          if (this.reconcileRetryFalhas.get(sale.id) !== msg) {
            if (this.reconcileRetryFalhas.size > 500) this.reconcileRetryFalhas.clear();
            this.reconcileRetryFalhas.set(sale.id, msg);
            this.logger.warn(
              `[pdv] reconciliador: venda ${sale.id} PAGA (PagBank ${input.pagbankOrderId}) ` +
                `mas finalize falhou — vou re-tentar a cada ciclo. Motivo: ${msg}`,
            );
          }
          return { handled: false, reason: `finalize_retry_falhou: ${msg}` };
        }
      }

      /**
       * VENDA ONLINE FECHADA PELO CRON É `venda_online`, NÃO `pix` (19/08/2026).
       *
       * Caso Ivone / Moema (venda 95052462, 13:59): PIX gerado no painel
       * "Venda Online" (SEDEX, CEP da cliente), a cliente pagou, e este cron
       * chegou antes da vendedora — ele registrou `pix` de balcão e finalizou.
       * O finalize só abre pedido online quando TODOS os pagamentos são
       * `venda_online`, então: sem Order ON-, sem card pra separar, NFC-e
       * tentada numa venda que não pede nota e estoque baixado na vendedora.
       * A retaguarda só soube porque o dono foi lá apertar "Gerar pedido
       * online" na mão (ON-000034, 14:11).
       *
       * E esse "cron chega antes" não é azar: desde 12/08 a tela só deixa a
       * vendedora FINALIZAR depois do PIX confirmado — o mesmo sinal que
       * dispara este cron. Na prática TODA venda online por PIX PagBank paga
       * caía aqui como balcão. O link Pagar.me já tinha ganhado esta mesma
       * correção em 17/08 (caso Audrey Baldin); o PIX ficou pra trás.
       *
       * Como sabe que é venda online: a cobrança nasceu com `origem=
       * 'venda_online'` (o PDV marca ao gerar o PIX naquele painel) OU a
       * venda já tem forma de entrega — `entregaTipo` só existe nesse fluxo.
       * O segundo sinal cobre as cobranças criadas antes desta versão.
       */
      const cobranca: any = await (this.prisma as any).pagbankPayment
        .findUnique({ where: { pagbankOrderId: input.pagbankOrderId }, select: { origem: true, method: true } })
        .catch(() => null);
      const vendaOnline =
        ehOrigemVendaOnline(cobranca?.origem) || !!String(sale.entregaTipo || '').trim();
      /**
       * LINK DE PAGAMENTO DO PDV PELO PAGBANK (21/09). Mesmo `venda_online`,
       * com o tipo do link — e, quando a cliente pagou no CARTÃO, nada de
       * pixTxid/pixProvider: não foi PIX. A forma real fica em `formaLink`,
       * igual ao registro do link da Pagar.me (`PagarmeLinkReconcileService`).
       */
      const doLink = cobranca?.origem === ORIGEM_LINK_PAGBANK;
      const noCartao = String(cobranca?.method || '') === 'credit_card';

      await this.addPayment({
        saleId: sale.id,
        method: vendaOnline ? 'venda_online' : 'pix',
        valor: input.valor,
        details: doLink
          ? {
              tipo: TIPO_LINK_PAGBANK,
              origem: 'whatsapp_instagram',
              formaLink: noCartao ? 'credito' : 'pix',
              pagbankOrderId: input.pagbankOrderId,
              ...(noCartao
                ? {}
                : { pixTxid: input.pagbankOrderId, pixChave: 'PagBank', pixProvider: 'pagbank' }),
              linkPagbank: true,
              paidByWebhook: true,
              reconciliadoPeloCron: true,
            }
          : vendaOnline
          ? {
              // O MESMO registro que o botão FINALIZAR da tela grava pra
              // "Gerar PIX" — o finalize e os relatórios leem igual.
              tipo: 'pix_gerar',
              origem: 'whatsapp_instagram',
              pixTxid: input.pagbankOrderId,
              pixChave: 'PagBank',
              pixProvider: 'pagbank',
              pagbankOrderId: input.pagbankOrderId,
              pixPaidByWebhook: true,
              reconciliadoPeloCron: true,
            }
          : {
              pixTxid: input.pagbankOrderId,
              pixChave: 'PagBank',
              pixProvider: 'pagbank',
              pixPaidByWebhook: true,
              reconciliadoPeloCron: true,
            },
      });

      try {
        await this.finalize({ saleId: sale.id });
        this.logger.log(
          `[pdv] reconciliador fechou a venda ${sale.id} (PagBank ${input.pagbankOrderId}` +
            `${vendaOnline ? ', VENDA ONLINE → pedido de separação' : ''})`,
        );
        return { handled: true };
      } catch (e: any) {
        // Split (parte dinheiro/cartão, parte PIX): o pagamento entrou, mas
        // falta o resto — a vendedora fecha o restante na tela.
        this.logger.log(
          `[pdv] reconciliador registrou pagamento parcial na venda ${sale.id}: ${e?.message}`,
        );
        return { handled: true, reason: 'pagamento_parcial_registrado' };
      }
    } catch (e: any) {
      this.logger.warn(
        `[pdv] confirmPixPagoSeVendaAberta falhou (venda ${input.saleId}): ${e?.message || e}`,
      );
      return { handled: false, reason: e?.message || 'erro' };
    }
  }

  async cancel(input: { saleId: string; reason?: string }) {
    const sale = await (this.prisma as any).pdvSale.findUnique({
      where: { id: input.saleId },
      include: { payments: true },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    if (sale.status === 'cancelled')
      throw new BadRequestException('Venda já está cancelada');
    // Venda FINALIZADA só pode ser cancelada via Estorno master (senha de
    // administrador + justificativa + reversão de estoque/fiscal). O cancel
    // simples é só pra venda em aberto (carrinho) — não fura o estorno.
    if (sale.status === 'finalized')
      throw new BadRequestException(
        'Venda finalizada — use o Estorno (exige senha de administrador e justificativa).',
      );

    const updated = await (this.prisma as any).pdvSale.update({
      where: { id: sale.id },
      data: {
        status: 'cancelled',
        cancelledAt: new Date(),
        cancelReason: input.reason || null,
      },
    });

    /**
     * CASHBACK volta pro saldo da cliente.
     *
     * Carrinho cancelado é o caminho mais comum do PDV. Sem esta linha, a
     * cliente que aplicou o cashback e desistiu da compra perdia o saldo — e
     * a vendedora não teria como devolver por tela nenhuma.
     *
     * Só o USO volta: venda aberta nunca creditou nada, então não há crédito
     * a revogar aqui (isso é do estorno master, sobre venda finalizada).
     */
    await this.cashback.estornarUso(sale.id, 'venda cancelada');

    // Venda veio de "Puxar marcados" → DEVOLVE as peças pra tela de Marcados
    // (status 'puxado' → 'ativo'). Sem isso ficariam presas fora da tela.
    //
    // ⚠️ `marcadosRegistros` guarda `Marcado.id` (cuid) desde 07/08 — o nome do
    // campo é histórico. Este trecho ficou pra trás fazendo `Number(id)`, que
    // dá NaN num cuid e filtrava TUDO: cancelar a venda não devolvia peça
    // nenhuma. A peça sumia da tela de Marcados (presa em 'puxado') e a
    // vendedora, sem ela na tela, acabava resolvendo por outro caminho.
    // Medido em 31/08: 50 peças presas, R$ 4.495,15. Mesma chave que o
    // `erpStepFecharMarcados` já usava certo. As numéricas cobrem a venda
    // legada (pré-07/08), quando o campo guardava REGISTRO do Giga de verdade.
    try {
      const ids = String((sale as any).marcadosRegistros || '')
        .split(',')
        .map((s: string) => s.trim())
        .filter(Boolean);
      if (ids.length) {
        const legados = ids
          .filter((s) => /^\d+$/.test(s))
          .map((s) => BigInt(s));
        const r = await (this.prisma as any).marcado.updateMany({
          where: {
            status: 'puxado',
            saleId: sale.id,
            OR: [
              { id: { in: ids } },
              ...(legados.length ? [{ registroGiga: { in: legados } }] : []),
            ],
          },
          data: { status: 'ativo', saleId: null },
        });
        if (r?.count) this.logger.log(`[pdv] cancel: ${r.count} marcado(s) devolvido(s) pra tela (venda ${sale.id})`);
        else this.logger.warn(`[pdv] cancel: venda ${sale.id} tinha ${ids.length} marcado(s) mas nenhum voltou pra 'ativo'`);
      }
    } catch (e: any) {
      this.logger.warn(`[pdv] cancel: erro ao devolver marcados pra tela: ${e?.message || e}`);
    }

    // FIX: cancelar venda DEVOLVE o vale-troca usado nela. Sem isso, o cliente
    // que pagou com vale e teve a venda cancelada PERDIA o crédito (o vale
    // ficava 'used' pra sempre). Reverte pra 'completed' e limpa o uso.
    try {
      const valePayments = ((sale as any).payments || []).filter(
        (p: any) => p.method === 'vale_troca',
      );
      for (const p of valePayments) {
        let code: string | null = null;
        try {
          const det = typeof p.details === 'string' ? JSON.parse(p.details) : p.details;
          code = String(det?.creditoCode || '').trim().toUpperCase() || null;
        } catch { /* ignora */ }
        if (!code) continue;
        const ret = await (this.prisma as any).pdvReturn.findUnique({
          where: { creditoCode: code },
        });
        // Só restaura o vale se ele foi consumido JUSTAMENTE nesta venda.
        if (ret && ret.status === 'used' && ret.creditoUsadoEm === sale.id) {
          await (this.prisma as any).pdvReturn.update({
            where: { id: ret.id },
            data: { status: 'completed', creditoUsadoEm: null, creditoUsadoAt: null },
          });
          this.logger.log(`[pdv] cancel: vale ${code} DEVOLVIDO (venda ${sale.id} cancelada)`);
        }
        /**
         * VALE DO SITE: mesma devolução, na tabela dele. A trava é a mesma —
         * só volta se foi ESTA venda que gastou (`usadoPdvSaleId`), senão
         * cancelar uma venda antiga ressuscitaria crédito já gasto em outra.
         */
        if (!ret) {
          try {
            const cupom = await (this.prisma as any).siteCupom.findUnique({ where: { code } });
            if (cupom && cupom.origem === 'troca' && cupom.usadoPdvSaleId === sale.id) {
              await (this.prisma as any).siteCupom.update({
                where: { code },
                data: {
                  usos: { decrement: 1 },
                  ativo: true,
                  usadoPdvSaleId: null,
                  usadoAt: null,
                },
              });
              this.logger.log(`[pdv] cancel: vale do SITE ${code} DEVOLVIDO (venda ${sale.id} cancelada)`);
            }
          } catch (e2: any) {
            this.logger.warn(`[pdv] cancel: falha ao devolver vale do site ${code}: ${e2?.message || e2}`);
          }
        }
      }
      // ANULA vales RESIDUAIS gerados a partir desta venda (uso parcial). Sem
      // isso, restaurar o vale original E manter o residual = DUPLO crédito.
      // Só anula residuais ainda NÃO usados (se já foi gasto, não dá pra anular).
      const anulados = await (this.prisma as any).pdvReturn.updateMany({
        where: {
          originalSaleId: sale.id,
          modo: 'credito',
          status: { notIn: ['used', 'cancelled'] },
          motivo: { contains: 'residual', mode: 'insensitive' },
        },
        data: { status: 'cancelled' },
      });
      if (anulados?.count) {
        this.logger.log(`[pdv] cancel: ${anulados.count} vale(s) residual(is) anulado(s) da venda ${sale.id}`);
      }
    } catch (e: any) {
      this.logger.warn(`[pdv] cancel: erro ao devolver/anular vale: ${e?.message || e}`);
    }

    return updated;
  }

  // ═════════════════════════════════════════════════════════════════════════
  // RECONCILIACAO DE ESTOQUE — script admin pra baixar estoque retroativo
  // de vendas finalizadas que NAO baixaram estoque (bug historico fixado).
  //
  // Idempotente via flag stockDecreasedAt: vendas ja processadas sao puladas.
  // Pode rodar em modo dryRun=true (preview, sem mudar nada) ou execute.
  // ═════════════════════════════════════════════════════════════════════════

  // ═════════════════════════════════════════════════════════════════════════
  // CLEANUP de VENDAS FANTASMA — open + items vazios + criadas ha > X min.
  // Sao vendas criadas quando vendedora abre o PDV mas nao bipa nada e sai.
  // Acumulam ao longo do dia e poluem o "Pausadas". Esse metodo cancela elas
  // em lote (status='cancelled' com reason='auto-cleanup-fantasma').
  // ═════════════════════════════════════════════════════════════════════════
  async cleanupGhostSales(input: {
    olderThanMinutes?: number;
    storeCode?: string;
    dryRun?: boolean;
  }): Promise<{
    mode: 'dry-run' | 'executed';
    cutoff: string;
    storeCode: string | null;
    encontradas: number;
    canceladas: number;
    ids: string[];
  }> {
    const olderThanMinutes = Math.max(1, input.olderThanMinutes || 30);
    const cutoff = new Date(Date.now() - olderThanMinutes * 60 * 1000);
    const dryRun = !!input.dryRun;
    const storeCode = input.storeCode?.trim() || null;

    const where: any = {
      status: 'open',
      createdAt: { lt: cutoff },
      items: { none: {} },
    };
    if (storeCode) where.storeCode = storeCode;

    const fantasmas = await (this.prisma as any).pdvSale.findMany({
      where,
      select: { id: true },
      take: 500,
    });
    const ids = (fantasmas as any[]).map((s) => s.id);

    if (dryRun || ids.length === 0) {
      return {
        mode: dryRun ? 'dry-run' : 'executed',
        cutoff: cutoff.toISOString(),
        storeCode,
        encontradas: ids.length,
        canceladas: 0,
        ids,
      };
    }

    const r = await (this.prisma as any).pdvSale.updateMany({
      where: { id: { in: ids } },
      data: {
        status: 'cancelled',
        cancelledAt: new Date(),
        cancelReason: 'auto-cleanup-fantasma',
      },
    });

    this.logger.log(`[pdv/cleanup] ${r.count} venda(s) fantasma canceladas (criadas antes de ${cutoff.toISOString()})`);

    return {
      mode: 'executed',
      cutoff: cutoff.toISOString(),
      storeCode,
      encontradas: ids.length,
      canceladas: r.count,
      ids,
    };
  }

  async reconcileStockBacklog(input: {
    sinceIso?: string;
    untilIso?: string;
    storeCode?: string;
    dryRun?: boolean;
    limit?: number;
  }): Promise<{
    mode: 'dry-run' | 'executed';
    sinceIso: string;
    untilIso: string;
    storeCode: string | null;
    totalSalesEncontradas: number;
    salesProcessadas: number;
    itemsAgregados: number;
    qtdTotal: number;
    falhas: Array<{ saleId: string; storeCode: string; error: string }>;
    aplicados: number;
    finished: boolean;
  }> {
    const sinceIso = input.sinceIso
      || new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const since = new Date(sinceIso);
    const untilIso = input.untilIso || new Date().toISOString();
    const until = new Date(untilIso);
    const limit = Math.max(1, Math.min(500, input.limit || 100));
    const dryRun = !!input.dryRun;
    const storeCode = input.storeCode?.trim() || null;

    const where: any = {
      status: 'finalized',
      finalizedAt: { gte: since, lte: until },
      stockDecreasedAt: null,
      // CRÍTICO: venda de TREINO fica finalizada SEM baixa de estoque DE
      // PROPÓSITO (finalize pula ERP). Sem este filtro, o backfill pegava
      // essas vendas e baixava estoque REAL no Wincred — era a causa do
      // "modo treinamento baixando estoque" (loja 15, jun/2026).
      isTraining: false,
    };
    if (storeCode) where.storeCode = storeCode;

    const totalSalesEncontradas = await (this.prisma as any).pdvSale.count({ where });

    const sales = await (this.prisma as any).pdvSale.findMany({
      where,
      orderBy: { finalizedAt: 'asc' },
      take: limit,
      include: {
        items: {
          select: { id: true, sku: true, qty: true, ref: true, promoTag: true },
        },
      },
    });

    const falhas: Array<{ saleId: string; storeCode: string; error: string }> = [];
    let aplicados = 0;
    let itemsAgregados = 0;
    let qtdTotal = 0;

    for (const sale of sales as any[]) {
      try {
        // Mesmo critério do bipe (isStockEligibleItem): produto real com
        // desconto manual (promoTag='MANUAL' + sku/ref reais) TAMBÉM baixa.
        const eligible = (sale.items as any[]).filter((it) => this.isStockEligibleItem(it));
        const stockItems = eligible.map((it) => ({
          sku: String(it.sku || '').trim(),
          qty: Math.max(1, Number(it.qty) || 1),
          storeCode: sale.storeCode,
        }));

        if (stockItems.length === 0) {
          if (!dryRun) {
            await (this.prisma as any).pdvSale.update({
              where: { id: sale.id },
              data: { stockDecreasedAt: new Date() },
            });
          }
          continue;
        }

        itemsAgregados += stockItems.length;
        qtdTotal += stockItems.reduce((s, i) => s + i.qty, 0);

        if (dryRun) continue;

        // Mesma régua do erpStepBaixarEstoque: a baixa é do Flow.
        if (escritaGigaBloqueada(this.erp.isWriteEnabled)) {
          falhas.push({
            saleId: sale.id,
            storeCode: sale.storeCode,
            error: 'ERP_WRITE_ENABLED=false — sem permissao pra baixar estoque',
          });
          continue;
        }

        const r = await this.erp.decreaseStock(stockItems, {
          allowNegative: true,
          skipNotFound: true,
        });

        if (!r.success) {
          falhas.push({
            saleId: sale.id,
            storeCode: sale.storeCode,
            error: r.error || 'falha desconhecida',
          });
        } else {
          aplicados++;
          const nowStamp = new Date();
          await (this.prisma as any).pdvSale.update({
            where: { id: sale.id },
            data: { stockDecreasedAt: nowStamp },
          });
          const ids = eligible.map((it: any) => it.id).filter(Boolean);
          if (ids.length > 0) {
            await (this.prisma as any).pdvSaleItem.updateMany({
              where: { id: { in: ids } },
              data: { stockDecreasedAt: nowStamp },
            });
          }
        }
      } catch (e: any) {
        falhas.push({
          saleId: sale.id,
          storeCode: sale.storeCode,
          error: e?.message || String(e),
        });
      }
    }

    return {
      mode: dryRun ? 'dry-run' : 'executed',
      sinceIso,
      untilIso,
      storeCode,
      totalSalesEncontradas,
      salesProcessadas: (sales as any[]).length,
      itemsAgregados,
      qtdTotal,
      falhas,
      aplicados,
      finished: (sales as any[]).length < limit,
    };
  }

  // ═════════════════════════════════════════════════════════════════════════
  // BACKFILL de ESTOQUE FANTASMA "MANUAL" (16/07)
  //
  // Caso invisível ao reconcile normal: produto REAL (sku/ref de catálogo)
  // vendido com DESCONTO MANUAL por item ganhou promoTag='MANUAL' e o filtro
  // antigo o excluía da baixa — MAS a venda marcava sale.stockDecreasedAt do
  // mesmo jeito. Resultado: item nunca baixou e o reconcile (que busca
  // sale.stockDecreasedAt=null) nunca o via.
  //
  // Aqui a busca é POR ITEM: promoTag='MANUAL' + sku/ref reais + a flag NOVA
  // item.stockDecreasedAt=null. Idempotente via essa flag por item — a baixa
  // do bipe/reconcile (já corrigidos) também a marca, então nada roda 2x.
  // ═════════════════════════════════════════════════════════════════════════
  async reconcileManualStockBacklog(input: {
    sinceIso?: string;
    untilIso?: string;
    storeCode?: string;
    dryRun?: boolean;
    limit?: number;
  }): Promise<{
    mode: 'dry-run' | 'executed';
    sinceIso: string;
    untilIso: string;
    storeCode: string | null;
    itemsEncontrados: number;
    qtdTotal: number;
    porLoja: Record<string, { itens: number; qtd: number }>;
    amostra: Array<{ saleId: string; storeCode: string; sku: string; ref: string | null; qty: number; finalizedAt: string | null }>;
    aplicados: number;
    falhas: Array<{ itemId: string; sku: string; storeCode: string; error: string }>;
    finished: boolean;
  }> {
    const sinceIso = input.sinceIso
      || new Date(Date.now() - 180 * 24 * 60 * 60 * 1000).toISOString();
    const since = new Date(sinceIso);
    const untilIso = input.untilIso || new Date().toISOString();
    const until = new Date(untilIso);
    const limit = Math.max(1, Math.min(2000, input.limit || 1000));
    const dryRun = !!input.dryRun;
    const storeCode = input.storeCode?.trim() || null;

    // Itens MANUAL de produto real ainda não baixados, em vendas finalizadas
    // (não treino) na janela. O sku/ref reais separam do avulso (MANUAL-...).
    const where: any = {
      promoTag: 'MANUAL',
      stockDecreasedAt: null,
      NOT: [
        { sku: { startsWith: 'MANUAL-' } },
        { ref: 'MANUAL' },
        { ref: 'MARCADO' },
      ],
      sale: {
        is: {
          status: 'finalized',
          isTraining: false,
          finalizedAt: { gte: since, lte: until },
          ...(storeCode ? { storeCode } : {}),
        },
      },
    };

    const items: any[] = await (this.prisma as any).pdvSaleItem.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: {
        id: true, sku: true, ref: true, qty: true,
        sale: { select: { id: true, storeCode: true, finalizedAt: true } },
      },
    });

    const porLoja: Record<string, { itens: number; qtd: number }> = {};
    let qtdTotal = 0;
    for (const it of items) {
      const loja = String(it.sale?.storeCode || '??');
      const q = Math.max(1, Number(it.qty) || 1);
      qtdTotal += q;
      if (!porLoja[loja]) porLoja[loja] = { itens: 0, qtd: 0 };
      porLoja[loja].itens += 1;
      porLoja[loja].qtd += q;
    }
    const amostra = items.slice(0, 30).map((it) => ({
      saleId: it.sale?.id,
      storeCode: it.sale?.storeCode,
      sku: it.sku,
      ref: it.ref,
      qty: it.qty,
      finalizedAt: it.sale?.finalizedAt ? new Date(it.sale.finalizedAt).toISOString() : null,
    }));

    const base = {
      sinceIso, untilIso, storeCode,
      itemsEncontrados: items.length,
      qtdTotal, porLoja, amostra,
      finished: items.length < limit,
    };

    if (dryRun) {
      return { mode: 'dry-run', ...base, aplicados: 0, falhas: [] };
    }

    // Mesma régua do erpStepBaixarEstoque: a baixa é do Flow.
    if (escritaGigaBloqueada(this.erp.isWriteEnabled)) {
      return {
        mode: 'executed', ...base, aplicados: 0,
        falhas: items.map((it) => ({
          itemId: it.id, sku: it.sku, storeCode: it.sale?.storeCode,
          error: 'ERP_WRITE_ENABLED=false — sem permissao pra baixar estoque',
        })),
      };
    }

    let aplicados = 0;
    const falhas: Array<{ itemId: string; sku: string; storeCode: string; error: string }> = [];

    // Baixa item a item (cada um pode ser de loja diferente) e marca a flag
    // POR ITEM só quando a baixa dá certo — retry seguro.
    for (const it of items) {
      const loja = String(it.sale?.storeCode || '').trim();
      const sku = String(it.sku || '').trim();
      const qty = Math.max(1, Number(it.qty) || 1);
      if (!loja || !sku) {
        falhas.push({ itemId: it.id, sku, storeCode: loja, error: 'sku/loja ausente' });
        continue;
      }
      try {
        const r = await this.erp.decreaseStock(
          [{ sku, qty, storeCode: loja }],
          { allowNegative: true, skipNotFound: true },
        );
        if (!r.success) {
          falhas.push({ itemId: it.id, sku, storeCode: loja, error: r.error || 'falha desconhecida' });
          continue;
        }
        await (this.prisma as any).pdvSaleItem.update({
          where: { id: it.id },
          data: { stockDecreasedAt: new Date() },
        });
        aplicados++;
      } catch (e: any) {
        falhas.push({ itemId: it.id, sku, storeCode: loja, error: e?.message || String(e) });
      }
    }

    this.logger.log(
      `[pdv/reconcile-manual] ${aplicados} item(s) MANUAL baixado(s), ${falhas.length} falha(s) ` +
      `(janela ${sinceIso}..${untilIso})`,
    );

    return { mode: 'executed', ...base, aplicados, falhas };
  }

  /**
   * Stub do XML NFC-e — só pra mostrar na UI o que SERIA enviado pra SEFAZ.
   * Quando integrar SEFAZ real, vira o XML assinado de verdade.
   */
  private buildNfceStub(sale: any, paymentMethod: string) {
    const numero = String(Date.now()).slice(-9);
    const serie = '001';
    // Chave fictícia (44 dígitos) só pra preview
    const chave = `35${new Date().toISOString().slice(2, 7).replace('-', '')}00000000000000550010000000000${numero}`.slice(0, 44);

    const itensXml = sale.items
      .map((it: any, idx: number) => `
    <det nItem="${idx + 1}">
      <prod>
        <cProd>${it.sku}</cProd>
        <cEAN>${it.ean || 'SEM GTIN'}</cEAN>
        <xProd>${this.escapeXml(it.descricao)}</xProd>
        <NCM>${it.ncm || '00000000'}</NCM>
        <CFOP>${it.cfop || '5102'}</CFOP>
        <uCom>UN</uCom>
        <qCom>${it.qty}.00</qCom>
        <vUnCom>${it.precoUnit.toFixed(2)}</vUnCom>
        <vProd>${it.total.toFixed(2)}</vProd>
      </prod>
    </det>`)
      .join('');

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<NFe xmlns="http://www.portalfiscal.inf.br/nfe">
  <infNFe Id="NFe${chave}" versao="4.00">
    <ide>
      <cUF>35</cUF>
      <natOp>VENDA AO CONSUMIDOR</natOp>
      <mod>65</mod>
      <serie>${serie}</serie>
      <nNF>${numero}</nNF>
      <dhEmi>${new Date().toISOString()}</dhEmi>
      <tpNF>1</tpNF>
      <tpAmb>2</tpAmb>
    </ide>
    <emit>
      <CNPJ>00000000000000</CNPJ>
      <xNome>LURDS PLUS SIZE - ${this.escapeXml(sale.storeName)}</xNome>
    </emit>
    ${sale.customerCpf ? `<dest><CPF>${sale.customerCpf}</CPF>${sale.customerName ? `<xNome>${this.escapeXml(sale.customerName)}</xNome>` : ''}</dest>` : ''}
    ${itensXml}
    <total>
      <ICMSTot>
        <vProd>${sale.subtotal.toFixed(2)}</vProd>
        <vDesc>${sale.desconto.toFixed(2)}</vDesc>
        <vNF>${sale.total.toFixed(2)}</vNF>
      </ICMSTot>
    </total>
    <pag>
      <detPag>
        <tPag>${this.mapPaymentToTpag(paymentMethod)}</tPag>
        <vPag>${sale.total.toFixed(2)}</vPag>
      </detPag>
    </pag>
  </infNFe>
</NFe>`;
    return { xml, numero, serie, chave };
  }

  private escapeXml(s: string): string {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  private mapPaymentToTpag(method: string): string {
    // Códigos SEFAZ tabela 38
    switch (method) {
      case 'dinheiro': return '01';
      case 'cheque': return '02';
      case 'credito': return '03';
      case 'debito': return '04';
      case 'crediario': return '05';
      case 'pix': return '17';
      case 'vale': return '10';
      default: return '99';
    }
  }
}
