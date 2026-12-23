/**
 * LOJA-CANAL — a loja que vende mas não tem arara, balcão nem moto (13/SITE).
 *
 * Espelho de `backend/src/common/loja-canal.ts`. Na tela ela serve pra uma
 * pergunta só: "a peça desta venda pode sair na mão da cliente AGORA?". Na
 * loja-canal a resposta é sempre não — toda peça vendida ali precisa de uma
 * loja que separe, então a venda precisa da forma de entrega antes de fechar
 * (23/12/2026, pedido LP-003020: venda paga com vale-troca fechou sozinha no
 * caixa da 13, gastou o vale e não gerou pedido nem card).
 *
 * A lista é fixa aqui de propósito: quem DECIDE é o servidor (a env
 * `LOJA_CANAL_CODES` e a trava do fechamento). Se nascer outra loja-canal e
 * esta lista ficar pra trás, a tela só deixa de perguntar antes — o servidor
 * continua recusando o fechamento, com o motivo.
 */
const LOJA_CANAL_CODES = ['13'];

export function ehLojaCanal(code?: string | null): boolean {
  const c = String(code ?? '').trim().replace(/^0+/, '');
  if (!c) return false;
  return LOJA_CANAL_CODES.some((canal) => canal.replace(/^0+/, '') === c);
}
