/**
 * ITEM QUE NÃO É PEÇA — linha de venda que não existe no estoque de loja
 * nenhuma e portanto NUNCA pode ser roteada/separada.
 *
 * Hoje são duas famílias:
 *   - FRETE   → `ref='FRETE'`/`sku='FRETE'`, a linha de frete à parte da venda
 *               online (PdvService.setFrete).
 *   - MANUAL  → `sku='MANUAL-<timestamp>'`/`ref='MANUAL'`, linha avulsa
 *               (vale presente, ajuste). Produto real com desconto manual tem
 *               sku/ref de catálogo e NÃO cai aqui — a regra é a mesma do
 *               `isStockEligibleItem` do PDV.
 *
 * ⚠️ POR QUE EXISTE (14/08): o primeiro pedido online (ON-000001) copiou os
 * itens da venda inteiros pro Order. O FRETE virou OrderItem, o roteamento
 * procurou estoque do SKU "FRETE" em 14 lojas, não achou — e o pedido nasceu
 * em **"Ruptura: 1 SKU(s) sem estoque em nenhuma loja ativa"** com a matriz
 * achando que faltava peça. Faltava frete, que não é peça.
 */
export function ehItemSemEstoque(it: {
  sku?: string | null;
  ref?: string | null;
  promoTag?: string | null;
}): boolean {
  const sku = String(it?.sku ?? '').trim().toUpperCase();
  const ref = String(it?.ref ?? '').trim().toUpperCase();
  if (!sku) return true;
  if (sku === 'FRETE' || ref === 'FRETE') return true;
  if (sku.startsWith('MANUAL-') || ref === 'MANUAL') return true;
  return false;
}

/**
 * PEÇA QUE O ROTEAMENTO PODE MANDAR PRA UMA LOJA (21/12/2026 — LP-003142).
 *
 * Além de frete/manual, fica de fora a peça CANCELADA na ficha
 * (`cancelledAt`): a cliente desistiu dela e o valor foi devolvido. O
 * roteamento do pedido inteiro (`previewRoute`) lia `order.items` cru — a peça
 * cancelada entrava na conta da engine, podia abrir card numa loja só pra ela
 * e, se a rede não tivesse o código, derrubava a separação das peças VIVAS
 * como "ruptura". A gravação do card já ignorava a cancelada
 * (`confirmRoute`); faltava a engine nem ficar sabendo dela.
 */
export function ehPecaRoteavel(it: {
  sku?: string | null;
  ref?: string | null;
  cancelledAt?: Date | string | null;
}): boolean {
  return !it?.cancelledAt && !ehItemSemEstoque(it);
}

/**
 * CARDS QUE SEGURAM A TROCA DA FORMA DE ENTREGA (21/12/2026 — LP-003142).
 *
 * Retirada/motoboy mudam quem atende e refazem o roteamento, então card que
 * já passou de "separando" trava a troca: a peça saiu da arara. Card
 * CANCELADO não é peça que saiu — é card morto (pedido cancelado e reaberto,
 * recalcular antigo). Ele contava como "avançado" e a tela respondia "a peça
 * já saiu" pra um pedido sem loja nenhuma trabalhando.
 */
export function cardsQueTravamATrocaDeEntrega<T extends { status?: string | null }>(cards: T[]): T[] {
  return (cards ?? []).filter((c) => !['new', 'separating', 'cancelled'].includes(String(c?.status ?? '')));
}
