import {
  MARCA_CONFERENCIA_MATRIZ,
  conferenciaMatrizLigada,
  conferenciaMatrizSeguraCard,
  exigeConferenciaMatriz,
  mensagemDaTravaConferenciaMatriz,
  reaisDaConferencia,
  situacaoConferenciaMatriz,
  tetoConferenciaMatriz,
} from './conferencia-matriz';

/**
 * CONFERÊNCIA DA MATRIZ (dono, 29/12/2026 — chargeback): pedido do site acima
 * de R$ 499,00 não vira card de loja antes de a matriz conferir.
 */
const lp = (extra: Record<string, any> = {}) => ({
  id: 'o1',
  source: 'ecommerce',
  totalAmount: 531.71,
  conferidoMatrizEm: null,
  conferidoMatrizPor: null,
  routingResult: null,
  ...extra,
});

const prismaCom = (nota: boolean) => ({
  orderHistory: { findFirst: jest.fn(async () => (nota ? { id: 'h1' } : null)) },
});

describe('conferência da matriz — a régua', () => {
  describe('quem exige', () => {
    it('pedido do site (LP) acima de R$ 499,00 exige', () => {
      expect(exigeConferenciaMatriz(lp(), {})).toBe(true);
      expect(exigeConferenciaMatriz(lp({ totalAmount: 499.01 }), {})).toBe(true);
      expect(exigeConferenciaMatriz(lp({ totalAmount: '1200.00' }), {})).toBe(true);
    });

    it('R$ 499,00 cravado não exige — a ordem é "acima de"', () => {
      expect(exigeConferenciaMatriz(lp({ totalAmount: 499 }), {})).toBe(false);
      expect(exigeConferenciaMatriz(lp({ totalAmount: 498.999 }), {})).toBe(false);
      expect(exigeConferenciaMatriz(lp({ totalAmount: 79.9 }), {})).toBe(false);
    });

    it('float sujo não decide: 499.00000001 é R$ 499,00', () => {
      expect(exigeConferenciaMatriz(lp({ totalAmount: 499.00000001 }), {})).toBe(false);
      expect(exigeConferenciaMatriz(lp({ totalAmount: 499.005 }), {})).toBe(true);
    });

    it('venda online do PDV, live e site antigo ficam fora', () => {
      for (const source of ['pdv_online', 'live', 'site', '', null, undefined]) {
        expect(exigeConferenciaMatriz(lp({ source }), {})).toBe(false);
      }
    });

    it('total vazio/lixo não exige (e não estoura)', () => {
      for (const totalAmount of [null, undefined, '', 'abc']) {
        expect(exigeConferenciaMatriz(lp({ totalAmount }), {})).toBe(false);
      }
      expect(exigeConferenciaMatriz(null, {})).toBe(false);
    });
  });

  describe('as chaves', () => {
    it('ligada por omissão; só "0" desliga', () => {
      expect(conferenciaMatrizLigada({})).toBe(true);
      expect(conferenciaMatrizLigada({ CONFERENCIA_MATRIZ: '1' })).toBe(true);
      expect(conferenciaMatrizLigada({ CONFERENCIA_MATRIZ: ' 0 ' })).toBe(false);
      expect(exigeConferenciaMatriz(lp(), { CONFERENCIA_MATRIZ: '0' })).toBe(false);
    });

    it('teto muda por env, com vírgula ou ponto', () => {
      expect(tetoConferenciaMatriz({})).toBe(499);
      expect(tetoConferenciaMatriz({ CONFERENCIA_MATRIZ_ACIMA_DE: '799,90' })).toBe(799.9);
      expect(tetoConferenciaMatriz({ CONFERENCIA_MATRIZ_ACIMA_DE: '300' })).toBe(300);
      expect(exigeConferenciaMatriz(lp({ totalAmount: 350 }), { CONFERENCIA_MATRIZ_ACIMA_DE: '300' })).toBe(true);
      expect(exigeConferenciaMatriz(lp(), { CONFERENCIA_MATRIZ_ACIMA_DE: '799,90' })).toBe(false);
    });

    it('teto inválido cai no padrão — nunca em "sem teto"', () => {
      for (const v of ['abc', '-5', 'NaN', '   ']) {
        expect(tetoConferenciaMatriz({ CONFERENCIA_MATRIZ_ACIMA_DE: v })).toBe(499);
      }
    });

    it('teto 0 é decisão: todo pedido do site com valor passa pela matriz', () => {
      expect(exigeConferenciaMatriz(lp({ totalAmount: 50 }), { CONFERENCIA_MATRIZ_ACIMA_DE: '0' })).toBe(true);
    });
  });

  describe('a situação que a tela lê', () => {
    it('pendente e nunca roteado → segura o card', () => {
      expect(situacaoConferenciaMatriz(lp(), {}, {})).toMatchObject({
        exige: true, teto: 499, pendente: true, seguraCard: true, conferidoEm: null, conferidoPor: null,
      });
    });

    it('carimbado → não pende, e diz quem e quando', () => {
      const s = situacaoConferenciaMatriz(
        lp({ conferidoMatrizEm: new Date('2026-12-29T20:10:00Z'), conferidoMatrizPor: 'Taline' }),
        {},
        {},
      );
      expect(s).toMatchObject({
        exige: true, pendente: false, seguraCard: false,
        conferidoEm: '2026-12-29T20:10:00.000Z', conferidoPor: 'Taline',
      });
    });

    it('nota do botão antigo (27/08) vale como conferência', () => {
      expect(situacaoConferenciaMatriz(lp(), { notaLegada: true }, {})).toMatchObject({
        exige: true, pendente: false, seguraCard: false,
      });
    });

    it('🚨 pedido JÁ roteado sem conferência: pende na tela, mas NÃO segura card (recalcular não pode ficar sem card)', () => {
      const s = situacaoConferenciaMatriz(lp({ routingResult: '{"strategy":"single-store"}' }), {}, {});
      expect(s).toMatchObject({ exige: true, pendente: true, seguraCard: false });
    });

    it('pedido que não exige → tudo falso', () => {
      expect(situacaoConferenciaMatriz(lp({ totalAmount: 100 }), {}, {})).toMatchObject({
        exige: false, pendente: false, seguraCard: false,
      });
    });
  });

  describe('a porta (conferenciaMatrizSeguraCard)', () => {
    it('segura o LP acima do teto sem carimbo e sem nota', async () => {
      const prisma = prismaCom(false);
      await expect(conferenciaMatrizSeguraCard(prisma, lp(), {})).resolves.toBe(true);
      expect(prisma.orderHistory.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { orderId: 'o1', note: { contains: MARCA_CONFERENCIA_MATRIZ } },
        }),
      );
    });

    it('nota antiga no histórico abre a porta', async () => {
      await expect(conferenciaMatrizSeguraCard(prismaCom(true), lp(), {})).resolves.toBe(false);
    });

    it('não consulta o banco quando a régua já decidiu', async () => {
      const casos = [
        lp({ totalAmount: 100 }),
        lp({ source: 'pdv_online' }),
        lp({ conferidoMatrizEm: new Date() }),
        lp({ routingResult: '{}' }),
      ];
      for (const c of casos) {
        const prisma = prismaCom(false);
        await expect(conferenciaMatrizSeguraCard(prisma, c, {})).resolves.toBe(false);
        expect(prisma.orderHistory.findFirst).not.toHaveBeenCalled();
      }
    });

    it('erro do banco SOBE — trava não falha aberta', async () => {
      const prisma = {
        orderHistory: {
          findFirst: jest.fn(async () => {
            throw new Error('banco fora');
          }),
        },
      };
      await expect(conferenciaMatrizSeguraCard(prisma, lp(), {})).rejects.toThrow('banco fora');
    });
  });

  it('o "não" da tela diz o pedido, os valores e o que fazer', () => {
    const msg = mensagemDaTravaConferenciaMatriz('LP-003197', 531.71, {});
    expect(msg).toContain('LP-003197');
    expect(msg).toContain('R$ 499,00');
    expect(msg).toContain('R$ 531,71');
    expect(msg).toContain('Conferi — liberar separação');
    // A mensagem de recusa não pode se passar por conferência no histórico.
    expect(msg).not.toContain(MARCA_CONFERENCIA_MATRIZ);
  });

  it('reais com vírgula', () => {
    expect(reaisDaConferencia(531.71)).toBe('R$ 531,71');
    expect(reaisDaConferencia(499)).toBe('R$ 499,00');
  });
});
