import { motivoLojaCanalSemEntrega, vendaViraPedidoOnline } from './venda-vira-pedido-online';

const pag = (...methods: string[]) => methods.map((method) => ({ method }));

describe('motivoLojaCanalSemEntrega — a loja-canal não tem balcão (LP-003020, 23/12)', () => {
  const base = {
    lojaCanal: true,
    treino: false,
    temPeca: true,
    payments: pag('vale_troca'),
    entregaTipo: null as string | null,
    entregaStoreCode: null as string | null,
    customerCep: '13201000',
  };

  it('o caso real: loja 13, 100% vale-troca, sem entrega → NÃO fecha', () => {
    const motivo = motivoLojaCanalSemEntrega(base);
    expect(motivo).toContain('forma de entrega');
    // A vendedora precisa saber que não perdeu o vale ao levar a recusa.
    expect(motivo).toContain('vale-troca já aplicado continua');
  });

  it('retirada/motoboy sem loja escolhida não fecha (senão nasce "retira na loja 13")', () => {
    expect(motivoLojaCanalSemEntrega({ ...base, entregaTipo: 'retirada' })).toContain('qual loja a cliente retira');
    expect(motivoLojaCanalSemEntrega({ ...base, entregaTipo: 'motoboy', entregaStoreCode: ' ' })).toContain('motoboy');
  });

  it('retirada com a loja escolhida fecha — e não pede CEP (regra de 18/08)', () => {
    expect(
      motivoLojaCanalSemEntrega({ ...base, entregaTipo: 'retirada', entregaStoreCode: '10', customerCep: null }),
    ).toBeNull();
  });

  it('PAC/SEDEX sem CEP não fecha: sem ele o pedido não nasce e a venda cairia no balcão calada', () => {
    expect(motivoLojaCanalSemEntrega({ ...base, entregaTipo: 'sedex', customerCep: '' })).toContain('CEP');
    expect(motivoLojaCanalSemEntrega({ ...base, entregaTipo: 'pac', customerCep: '1320' })).toContain('CEP');
    expect(motivoLojaCanalSemEntrega({ ...base, entregaTipo: 'pac', customerCep: '13201-000' })).toBeNull();
  });

  it('motoboy com loja também precisa do CEP (a moto vai até a casa dela)', () => {
    expect(
      motivoLojaCanalSemEntrega({ ...base, entregaTipo: 'motoboy', entregaStoreCode: '10', customerCep: null }),
    ).toContain('CEP');
  });

  it('loja FÍSICA não é tocada: troca par de balcão continua fechando', () => {
    expect(motivoLojaCanalSemEntrega({ ...base, lojaCanal: false })).toBeNull();
  });

  it('treino, venda sem peça e venda sem pagamento passam', () => {
    expect(motivoLojaCanalSemEntrega({ ...base, treino: true })).toBeNull();
    expect(motivoLojaCanalSemEntrega({ ...base, temPeca: false })).toBeNull();
    expect(motivoLojaCanalSemEntrega({ ...base, payments: [] })).toBeNull();
  });

  it('escopo estreito: outro pagamento na loja-canal não entra nesta trava', () => {
    // venda_online já vira pedido pela régua 1; dinheiro/pix ficam como estavam.
    expect(motivoLojaCanalSemEntrega({ ...base, payments: pag('vale_troca', 'venda_online') })).toBeNull();
    expect(motivoLojaCanalSemEntrega({ ...base, payments: pag('dinheiro') })).toBeNull();
    expect(motivoLojaCanalSemEntrega({ ...base, payments: pag('vale_troca', 'pix') })).toBeNull();
  });

  it('o que a trava libera é exatamente o que vira pedido online', () => {
    const ok = { ...base, entregaTipo: 'retirada', entregaStoreCode: '10' };
    expect(motivoLojaCanalSemEntrega(ok)).toBeNull();
    expect(vendaViraPedidoOnline(ok.payments, ok.entregaTipo)).toBe(true);
  });
});

describe('vendaViraPedidoOnline', () => {
  it('venda 100% venda_online vira pedido (fluxo que já existia)', () => {
    expect(vendaViraPedidoOnline(pag('venda_online'), 'sedex')).toBe(true);
    expect(vendaViraPedidoOnline(pag('venda_online', 'venda_online'), null)).toBe(true);
  });

  it('venda_online sem entregaTipo vira pedido mesmo assim (ON-000105: cron fecha com entrega em branco)', () => {
    expect(vendaViraPedidoOnline(pag('venda_online'), null)).toBe(true);
    expect(vendaViraPedidoOnline(pag('venda_online'), '')).toBe(true);
  });

  it('TROCA ONLINE com diferença: vale_troca + venda_online vira pedido (caso loja 08, 25/08)', () => {
    expect(vendaViraPedidoOnline(pag('vale_troca', 'venda_online'), 'sedex')).toBe(true);
    // Mesmo sem entregaTipo gravado — o pagamento online já prova o fluxo.
    expect(vendaViraPedidoOnline(pag('vale_troca', 'venda_online'), null)).toBe(true);
  });

  it('mistura de balcão + venda_online vira pedido (a peça viaja do mesmo jeito)', () => {
    expect(vendaViraPedidoOnline(pag('pix', 'venda_online'), null)).toBe(true);
    expect(vendaViraPedidoOnline(pag('venda_online', 'dinheiro'), null)).toBe(true);
  });

  it('TROCA PAR online: 100% vale_troca só vira pedido com forma de envio escolhida', () => {
    expect(vendaViraPedidoOnline(pag('vale_troca'), 'sedex')).toBe(true);
    expect(vendaViraPedidoOnline(pag('vale_troca', 'vale_troca'), 'pac')).toBe(true);
  });

  it('troca par de BALCÃO (vale_troca sem entrega) fica no balcão', () => {
    expect(vendaViraPedidoOnline(pag('vale_troca'), null)).toBe(false);
    expect(vendaViraPedidoOnline(pag('vale_troca'), '  ')).toBe(false);
  });

  it('pagamento de balcão com entregaTipo pra trás NÃO vira pedido (sem card falso na fila)', () => {
    expect(vendaViraPedidoOnline(pag('pix'), 'sedex')).toBe(false);
    expect(vendaViraPedidoOnline(pag('dinheiro'), 'motoboy')).toBe(false);
    expect(vendaViraPedidoOnline(pag('credito', 'vale_troca'), 'sedex')).toBe(false);
  });

  it('venda sem pagamento nenhum nunca vira pedido (every vacuoso da régua antiga)', () => {
    expect(vendaViraPedidoOnline([], 'sedex')).toBe(false);
    expect(vendaViraPedidoOnline(null, 'sedex')).toBe(false);
    expect(vendaViraPedidoOnline(undefined, null)).toBe(false);
  });

  it('método é normalizado (caixa/espaço)', () => {
    expect(vendaViraPedidoOnline(pag(' Venda_Online '), null)).toBe(true);
    expect(vendaViraPedidoOnline([{ method: 'VALE_TROCA' }], 'sedex')).toBe(true);
    expect(vendaViraPedidoOnline([{ method: null }], 'sedex')).toBe(false);
  });
});
