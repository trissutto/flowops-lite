/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  CONFERÊNCIA DA MATRIZ — pedido caro do site não vira card sem gente olhar
 *  (ordem do dono, 29/12/2026)
 *
 *  "A partir de agora todos os pedidos que vêm do site (LP) com valor total
 *  acima de 499,00 notifiquem PRIMEIRAMENTE a matriz, pra conferência dos
 *  dados da cliente e do pagamento, por questões de chargeback. Antes de
 *  gerar um card pra loja que vai separar, a matriz faz a conferência e
 *  libera o card."
 *
 *  O QUE HAVIA: desde 27/08 a ficha do pedido mostra a faixa "Pedido acima de
 *  R$ 499,99 — confirme os dados com a cliente", com um botão que grava uma
 *  NOTA no histórico. Era só aviso — nada no servidor lia a nota. Em 25/09
 *  nasceu a separação automática, que roteia o pedido segundos depois do
 *  pagamento: a faixa passou a aparecer num pedido que JÁ estava na loja
 *  (LP-003197, R$ 531,71). A casa levava chargeback sem ter falado com a
 *  cliente e sem prova nenhuma pra contestar.
 *
 *  A RÉGUA (uma só, lida por todas as portas):
 *   - vale pro pedido do SITE (`source = 'ecommerce'`, os LP-). Venda online
 *     do PDV (ON-) tem a trava dela (prova de pagamento, `prova-pagamento.ts`)
 *     e a live tem o trilho dela;
 *   - total ACIMA do teto (R$ 499,00; `CONFERENCIA_MATRIZ_ACIMA_DE` muda sem
 *     deploy). R$ 499,00 cravado não entra — "acima de";
 *   - `CONFERENCIA_MATRIZ=0` desliga tudo (kill-switch).
 *
 *  ONDE ELA TRAVA: no `RoutingService.confirmRoute` (toda criação de card
 *  passa por ali — clique da matriz, 1-clique, automática) e, antes dele, na
 *  `SeparacaoAutomaticaService` (pra máquina nem simular a rota).
 *
 *  🚨 A trava vale só pro PRIMEIRO roteamento do pedido (`routingResult`
 *  vazio). Re-rotear, recalcular e trocar loja APAGAM os cards ativos ANTES
 *  de chamar o `confirmRoute` — travar ali deixaria um pedido pago sem card
 *  nenhum (a família do "pedido pago sem card" de 08/09). Pedido que já foi
 *  roteado um dia passou pela porta (ou é anterior a ela).
 * ═══════════════════════════════════════════════════════════════════════════
 */

/**
 * A marca da nota de conferência no histórico. É a MESMA string que o botão
 * de 27/08 gravava — a ficha acha a nota por ela, e nota antiga continua
 * valendo como conferência (pedido conferido antes desta trava não trava).
 */
export const MARCA_CONFERENCIA_MATRIZ = 'VERIFICACAO MANUAL';

/** Só o pedido do site novo (LP-). */
export const ORIGEM_CONFERENCIA_MATRIZ = 'ecommerce';

/** Teto de fábrica: acima de R$ 499,00 a matriz confere. */
export const TETO_CONFERENCIA_MATRIZ_PADRAO = 499;

type Env = Record<string, string | undefined>;

/** `CONFERENCIA_MATRIZ=0` desliga. Ausente = LIGADA (o alçapão seria o contrário). */
export function conferenciaMatrizLigada(env: Env = process.env): boolean {
  return String(env.CONFERENCIA_MATRIZ ?? '').trim() !== '0';
}

/** O teto em reais. Env inválida (texto, negativo) cai no padrão — nunca em "sem teto". */
export function tetoConferenciaMatriz(env: Env = process.env): number {
  const raw = String(env.CONFERENCIA_MATRIZ_ACIMA_DE ?? '').trim().replace(',', '.');
  if (!raw) return TETO_CONFERENCIA_MATRIZ_PADRAO;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : TETO_CONFERENCIA_MATRIZ_PADRAO;
}

const centavos = (v: unknown): number => Math.round((Number(v) || 0) * 100);

export type PedidoDaConferencia = {
  id?: string | null;
  source?: string | null;
  totalAmount?: number | string | null;
  conferidoMatrizEm?: Date | string | null;
  conferidoMatrizPor?: string | null;
  routingResult?: string | null;
};

/** Este pedido é dos que a matriz confere? (origem + valor; não olha se já conferiu). */
export function exigeConferenciaMatriz(order: PedidoDaConferencia | null | undefined, env: Env = process.env): boolean {
  if (!order) return false;
  if (!conferenciaMatrizLigada(env)) return false;
  if (String(order.source ?? '') !== ORIGEM_CONFERENCIA_MATRIZ) return false;
  return centavos(order.totalAmount) > centavos(tetoConferenciaMatriz(env));
}

export type SituacaoConferenciaMatriz = {
  /** O pedido é dos que a matriz confere (origem + valor). */
  exige: boolean;
  /** O teto em vigor, em reais — a tela escreve o número a partir daqui. */
  teto: number;
  conferidoEm: string | null;
  conferidoPor: string | null;
  /** Exige e ninguém conferiu ainda. */
  pendente: boolean;
  /** Pendente E nunca roteado: é este o estado que SEGURA o card. */
  seguraCard: boolean;
};

/**
 * O retrato da conferência de um pedido — o que a lista e a ficha mostram.
 * `notaLegada` = existe a nota de 27/08 no histórico (conferido pelo botão
 * antigo, antes das colunas).
 */
export function situacaoConferenciaMatriz(
  order: PedidoDaConferencia | null | undefined,
  opts: { notaLegada?: boolean } = {},
  env: Env = process.env,
): SituacaoConferenciaMatriz {
  const exige = exigeConferenciaMatriz(order, env);
  const em = order?.conferidoMatrizEm ? new Date(order.conferidoMatrizEm as any) : null;
  const conferido = !!em || !!opts.notaLegada;
  const pendente = exige && !conferido;
  return {
    exige,
    teto: tetoConferenciaMatriz(env),
    conferidoEm: em && !Number.isNaN(em.getTime()) ? em.toISOString() : null,
    conferidoPor: order?.conferidoMatrizPor ? String(order.conferidoMatrizPor) : null,
    pendente,
    seguraCard: pendente && !String(order?.routingResult ?? '').trim(),
  };
}

/**
 * A pergunta das portas: este pedido está SEGURO pela conferência agora?
 *
 * Consulta o histórico só quando precisa (pedido que exige, sem carimbo e
 * nunca roteado) — a nota de 27/08 vale como conferência. Erro do banco SOBE:
 * trava que falha aberta não é trava.
 */
export async function conferenciaMatrizSeguraCard(
  prisma: any,
  order: PedidoDaConferencia | null | undefined,
  env: Env = process.env,
): Promise<boolean> {
  const semNota = situacaoConferenciaMatriz(order, {}, env);
  if (!semNota.seguraCard) return false;
  if (!order?.id) return true;
  const nota = await prisma.orderHistory.findFirst({
    where: { orderId: order.id, note: { contains: MARCA_CONFERENCIA_MATRIZ } },
    select: { id: true },
  });
  return !nota;
}

/** "R$ 499,00" — só pra texto de nota e mensagem. */
export function reaisDaConferencia(v: unknown): string {
  return `R$ ${(centavos(v) / 100).toFixed(2).replace('.', ',')}`;
}

/** O "não" que a tela mostra quando alguém tenta gerar card antes da conferência. */
export function mensagemDaTravaConferenciaMatriz(numero: string, total: unknown, env: Env = process.env): string {
  return (
    `Pedido ${numero} está AGUARDANDO CONFERÊNCIA DA MATRIZ — pedido do site acima de ` +
    `${reaisDaConferencia(tetoConferenciaMatriz(env))} (${reaisDaConferencia(total)}). ` +
    `Abra a ficha do pedido, confira os dados da cliente e o pagamento e clique em ` +
    `"Conferi — liberar separação". Só depois disso a loja recebe o card.`
  );
}
