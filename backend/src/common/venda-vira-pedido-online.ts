/**
 * Decide se uma venda FINALIZADA do PDV vira PEDIDO ONLINE (Order no trilho
 * do site: card de separação, roteamento, acerto fornecedora→vendedora) ou
 * segue o fluxo legado de balcão (baixa de estoque na própria loja, sem card).
 *
 * A régua antiga era "TODAS as payments são 'venda_online'" — e derrubava a
 * TROCA ONLINE: o crédito da troca entra como pagamento 'vale_troca' junto do
 * 'venda_online' da diferença, o every() falhava e a venda inteira caía no
 * balcão. Caso real (loja 08 São José, 25/08/2026): troca online de R$ 739,40
 * pra São Sebastião — vale_troca R$ 279,80 + link externo R$ 459,60, SEDEX
 * escolhido. O caixa fechou, o outbox baixou o estoque na vendedora e NENHUM
 * card nasceu: ninguém separa, cliente esperando, e nada avisa.
 *
 * Régua:
 * 1. QUALQUER pagamento 'venda_online' prova o fluxo online — só a tela de
 *    venda online cria esse método (PIX PagBank, link Pagar.me, PIX recebido,
 *    link externo). Vale/pix misturado no meio não muda a logística: a peça
 *    continua precisando viajar. Sem exigir entregaTipo, de propósito: venda
 *    fechada pelo cron do link fica com a entrega em branco (ON-000105) e o
 *    pedido precisa nascer mesmo assim, como "Entrega (não informada)".
 * 2. Venda 100% 'vale_troca' (troca par, sem diferença a cobrar) é online
 *    quando a loja escolheu forma de ENVIO (entregaTipo) — troca par de
 *    balcão, sem entrega, fica no balcão.
 * 3. Pagamento de balcão (pix/dinheiro/cartão) com entregaTipo preenchido NÃO
 *    vira pedido: entregaTipo pode ter ficado pra trás de um fluxo online
 *    abandonado, e card de peça que a cliente levou na mão é alarme falso na
 *    fila da loja.
 * 4. Venda sem pagamento nenhum nunca vira pedido (o every() vacuoso da régua
 *    antiga dizia que sim).
 */
export function vendaViraPedidoOnline(
  payments: Array<{ method?: string | null }> | null | undefined,
  entregaTipo?: string | null,
): boolean {
  const metodos = (payments ?? []).map((p) =>
    String(p?.method || '').trim().toLowerCase(),
  );
  if (!metodos.length) return false;
  if (metodos.some((m) => m === 'venda_online')) return true;
  return metodos.every((m) => m === 'vale_troca') && !!String(entregaTipo || '').trim();
}

/**
 * A VENDA DA LOJA-CANAL QUE FECHARIA SEM PEDIDO — devolve o motivo da recusa,
 * ou null quando pode fechar (23/12/2026, pedido LP-003020).
 *
 * A cliente devolveu o vestido em Jundiaí, ganhou o vale e quis outra peça pra
 * retirar na loja. O site recusou (o vale cobria o pedido inteiro, total R$ 0)
 * e a matriz fechou pelo PDV da loja 13/SITE: bipou a peça, aplicou o vale e o
 * caixa fechou sozinho — a tela finaliza no instante em que a venda fica 100%
 * paga, e ninguém perguntou a entrega. Pela régua 2 acima, 100% vale_troca SEM
 * entrega é "troca par de balcão": vale gasto, estoque baixado na loja-canal
 * (que não tem arara) e NENHUM pedido, NENHUM card. A cliente ficou sem vale e
 * sem peça, e nenhuma tela mostrava isso.
 *
 * A régua 2 continua certa pra loja física — lá a troca par de balcão existe e
 * é o caso comum. O que não existe é balcão na loja-canal (`common/loja-canal`:
 * "não tem arara, balcão nem moto"): peça vendida ali SEMPRE precisa de alguém
 * que separe. Então, só nela, a venda 100% vale-troca com peça não fecha sem
 * o que o pedido online precisa pra nascer:
 *   1. forma de entrega;
 *   2. retirada/motoboy → a LOJA que atende (senão o pedido nasce "retira na
 *      loja 13", o caso ON-000006);
 *   3. PAC/SEDEX → CEP (sem ele `criarDoFinalize` devolve null e a venda cai
 *      no balcão do mesmo jeito, calada).
 *
 * Recusar ANTES de fechar é o ponto: depois do finalize o vale já está gasto e
 * o estoque já baixou — só sobra resgate na mão.
 *
 * Escopo estreito de propósito: pagamento em dinheiro/pix na loja-canal não
 * entra (existem ~60 vendas assim e não sei dizer que são erro), e venda com
 * `venda_online` já vira pedido pela régua 1.
 */
export function motivoLojaCanalSemEntrega(v: {
  lojaCanal: boolean;
  treino?: boolean | null;
  /** A venda tem pelo menos uma PEÇA (frete, vale presente e linha manual não contam). */
  temPeca: boolean;
  payments: Array<{ method?: string | null }> | null | undefined;
  entregaTipo?: string | null;
  entregaStoreCode?: string | null;
  customerCep?: string | null;
}): string | null {
  if (!v.lojaCanal || v.treino || !v.temPeca) return null;
  const metodos = (v.payments ?? []).map((p) => String(p?.method || '').trim().toLowerCase());
  if (!metodos.length || !metodos.every((m) => m === 'vale_troca')) return null;

  const tipo = String(v.entregaTipo || '').trim().toLowerCase();
  const rodape = ' O vale-troca já aplicado continua na venda.';
  if (!tipo) {
    return (
      'A loja SITE não tem balcão: esta venda paga com vale-troca precisa da forma de entrega ' +
      'pra virar pedido e uma loja separar a peça. Escolha a entrega (retirada em qual loja, ' +
      'motoboy, PAC ou SEDEX) e finalize de novo.' +
      rodape
    );
  }
  if ((tipo === 'retirada' || tipo === 'motoboy') && !String(v.entregaStoreCode || '').trim()) {
    return (
      (tipo === 'retirada'
        ? 'Falta escolher em qual loja a cliente retira'
        : 'Falta escolher qual loja manda o motoboy') +
      ' — a loja SITE não tem balcão nem moto. Escolha a loja e finalize de novo.' +
      rodape
    );
  }
  if (tipo !== 'retirada' && String(v.customerCep || '').replace(/\D/g, '').length !== 8) {
    return (
      'Falta o CEP da cliente: sem ele o pedido de entrega não nasce e nenhuma loja separa a peça. ' +
      'Complete o endereço no cadastro (F6) e finalize de novo.' +
      rodape
    );
  }
  return null;
}
