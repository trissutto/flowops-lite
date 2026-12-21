import {
  MARGEM_FINAL_MS,
  casarExtrato,
  dataPagbank,
  donoDaTransacao,
  erroDoPagbank,
  janelaPagbank,
} from './extrato-pagbank';

const SALE_A = '0a1b2c3d-1111-4222-8333-aaaaaaaaaaaa';
const SALE_B = '0a1b2c3d-1111-4222-8333-bbbbbbbbbbbb';

describe('dataPagbank / janelaPagbank — a data vai em hora de Brasília', () => {
  it('formata YYYY-MM-DDTHH:mm em UTC−3', () => {
    expect(dataPagbank(new Date('2026-12-21T20:16:48.000Z'))).toBe('2026-12-21T17:16');
  });

  it('vira o dia pelo relógio de Brasília, não pelo UTC', () => {
    // 01:30 UTC do dia 22 ainda é 22:30 do dia 21 em Brasília
    expect(dataPagbank(new Date('2026-12-22T01:30:00.000Z'))).toBe('2026-12-21T22:30');
  });

  it('a data final nunca fica no futuro (o defeito do 13009)', () => {
    const agora = new Date('2026-12-21T20:16:48.000Z');
    const { initialDate, finalDate } = janelaPagbank(new Date(agora.getTime() - 7 * 24 * 3600 * 1000), agora);
    expect(initialDate).toBe('2026-12-14T17:16');
    expect(finalDate).toBe('2026-12-21T17:14');
    // lida como Brasília, a final tem que ser <= agora
    const finalComoInstante = new Date(`${finalDate}:00-03:00`).getTime();
    expect(finalComoInstante).toBeLessThanOrEqual(agora.getTime());
    expect(agora.getTime() - finalComoInstante).toBeGreaterThanOrEqual(MARGEM_FINAL_MS);
    // o formato antigo (UTC cru) caía 3 h à frente
    expect(new Date(`${agora.toISOString().slice(0, 16)}:00-03:00`).getTime()).toBeGreaterThan(agora.getTime());
  });

  it('início depois do fim não inverte a janela', () => {
    const agora = new Date('2026-12-21T20:16:48.000Z');
    const j = janelaPagbank(agora, agora);
    expect(j.initialDate).toBe(j.finalDate);
  });
});

describe('erroDoPagbank', () => {
  it('tira código e mensagem do XML de erro', () => {
    const xml =
      '<?xml version="1.0"?><errors><error><code>13009</code>' +
      '<message>finalDate must be lower than allowed limit.</message></error></errors>';
    expect(erroDoPagbank(xml)).toBe('13009 finalDate must be lower than allowed limit.');
  });

  it('corpo que não é XML de erro volta enxuto; vazio volta vazio', () => {
    expect(erroDoPagbank('Unauthorized')).toBe('Unauthorized');
    expect(erroDoPagbank(undefined)).toBe('');
  });
});

describe('donoDaTransacao', () => {
  it('referência que começa pelo saleId é da própria venda', () => {
    expect(donoDaTransacao(`${SALE_A}:15`, SALE_A)).toBe('propria');
    expect(donoDaTransacao(`${SALE_A}:01:T2`, SALE_A)).toBe('propria');
    expect(donoDaTransacao(`${SALE_A.toUpperCase()}:SITE`, SALE_A)).toBe('propria');
  });

  it('referência do Flow de outra venda é de OUTRA', () => {
    expect(donoDaTransacao(`${SALE_B}:02`, SALE_A)).toBe('outra');
    expect(donoDaTransacao('LP-003160', SALE_A)).toBe('outra');
    expect(donoDaTransacao('LP-003160-T2', null)).toBe('outra');
    expect(donoDaTransacao(`${SALE_B}:02`, null)).toBe('outra');
  });

  it('sem referência (maquininha, link de fora) não tem dono', () => {
    expect(donoDaTransacao('', SALE_A)).toBe('sem-dono');
    expect(donoDaTransacao(null, SALE_A)).toBe('sem-dono');
    expect(donoDaTransacao('PEDIDO 123', SALE_A)).toBe('sem-dono');
  });
});

describe('casarExtrato', () => {
  const criadoEm = new Date('2026-12-18T15:00:00-03:00');
  const tx = (code: string, valor: number, reference: string | null, horasDepois = 1) => ({
    code,
    valor,
    reference,
    data: new Date(criadoEm.getTime() + horasDepois * 3600 * 1000),
  });

  it('caso ON-001787: PIX de OUTRA venda com o mesmo valor NÃO prova o pedido', () => {
    const pedidos = [{ id: 'on-1787', total: 219.9, criadoEm, saleId: SALE_A }];
    const r = casarExtrato(pedidos, [tx('T1', 219.9, `${SALE_B}:02`)]);
    expect(r).toEqual([]);
  });

  it('transação da própria venda casa — mesmo com outra de mesmo valor por perto', () => {
    const pedidos = [{ id: 'p1', total: 219.9, criadoEm, saleId: SALE_A }];
    const r = casarExtrato(pedidos, [
      tx('T-outra', 219.9, `${SALE_B}:02`),
      tx('T-semdono', 219.9, null),
      tx('T-dela', 219.9, `${SALE_A}:15`),
    ]);
    expect(r).toHaveLength(1);
    expect(r[0].tx.code).toBe('T-dela');
    expect(r[0].dono).toBe('propria');
  });

  it('transação sem dono casa 1:1 e vem marcada como sem-dono', () => {
    const pedidos = [{ id: 'p1', total: 109.9, criadoEm, saleId: SALE_A }];
    const r = casarExtrato(pedidos, [tx('T1', 109.9, null)]);
    expect(r).toHaveLength(1);
    expect(r[0].dono).toBe('sem-dono');
  });

  it('duas transações sem dono de mesmo valor = ambíguo, não casa', () => {
    const pedidos = [{ id: 'p1', total: 109.9, criadoEm, saleId: SALE_A }];
    expect(casarExtrato(pedidos, [tx('T1', 109.9, null), tx('T2', 109.9, null, 5)])).toEqual([]);
  });

  it('transação sem dono disputada por dois pedidos não casa com nenhum', () => {
    const pedidos = [
      { id: 'p1', total: 109.9, criadoEm, saleId: SALE_A },
      { id: 'p2', total: 109.9, criadoEm, saleId: SALE_B },
    ];
    expect(casarExtrato(pedidos, [tx('T1', 109.9, null)])).toEqual([]);
  });

  it('pedido que já tem a própria transação não disputa a sem dono', () => {
    const pedidos = [
      { id: 'p1', total: 109.9, criadoEm, saleId: SALE_A },
      { id: 'p2', total: 109.9, criadoEm, saleId: null },
    ];
    const r = casarExtrato(pedidos, [tx('T-dela', 109.9, `${SALE_A}:07`), tx('T-solta', 109.9, null)]);
    expect(r.map((c) => [c.pedido.id, c.tx.code, c.dono])).toEqual([
      ['p1', 'T-dela', 'propria'],
      ['p2', 'T-solta', 'sem-dono'],
    ]);
  });

  it('valor diferente ou fora da janela (−12 h / +48 h) não casa', () => {
    const pedidos = [{ id: 'p1', total: 219.9, criadoEm, saleId: SALE_A }];
    expect(casarExtrato(pedidos, [tx('T1', 219.8, `${SALE_A}:15`)])).toEqual([]);
    expect(casarExtrato(pedidos, [tx('T1', 219.9, `${SALE_A}:15`, 49)])).toEqual([]);
    expect(casarExtrato(pedidos, [tx('T1', 219.9, `${SALE_A}:15`, -13)])).toEqual([]);
    expect(casarExtrato(pedidos, [tx('T1', 219.9, `${SALE_A}:15`, 47)])).toHaveLength(1);
  });

  it('pedido de valor zero nunca casa', () => {
    expect(casarExtrato([{ id: 'p1', total: 0, criadoEm, saleId: SALE_A }], [tx('T1', 0, null)])).toEqual([]);
  });
});
