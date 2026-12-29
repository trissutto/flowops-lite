import { ConferenciaMatrizService } from './conferencia-matriz.service';
import { MARCA_CONFERENCIA_MATRIZ } from '../common/conferencia-matriz';

/**
 * CONFERÊNCIA DA MATRIZ (dono, 29/12/2026) — o aviso e a liberação.
 * A régua (quem exige, teto, o que segura) é testada em
 * `common/conferencia-matriz.spec.ts`; aqui é o que o serviço FAZ com ela.
 */
function monta(opts: { order?: any; notaAntiga?: boolean; jaAvisado?: boolean; jaLiberado?: boolean } = {}) {
  const historico: Array<{ note: string; userId: string | null }> = [];
  const sockets: Array<{ evento: string; payload: any }> = [];
  const pushes: any[] = [];
  const whats: Array<{ numero: string; texto: string }> = [];
  const updates: any[] = [];
  const prisma: any = {
    order: {
      findUnique: jest.fn(async () => opts.order ?? null),
      updateMany: jest.fn(async (args: any) => {
        updates.push(args);
        if ('conferenciaMatrizAvisadaEm' in args.where) return { count: opts.jaAvisado ? 0 : 1 };
        if ('conferidoMatrizEm' in args.where) return { count: opts.jaLiberado ? 0 : 1 };
        return { count: 1 };
      }),
    },
    orderHistory: {
      findFirst: jest.fn(async () => (opts.notaAntiga ? { id: 'h0' } : null)),
      create: jest.fn(async ({ data }: any) => {
        historico.push({ note: String(data.note), userId: data.userId ?? null });
        return data;
      }),
    },
    user: { findUnique: jest.fn(async ({ where }: any) => (where.id === 'u-ok' ? { id: 'u-ok' } : null)) },
  };
  const gateway: any = { emitToAdmins: jest.fn((evento: string, payload: any) => sockets.push({ evento, payload })) };
  const push: any = {
    sendToAdmins: jest.fn(async (p: any) => {
      pushes.push(p);
      return { sent: 1, failed: 0 };
    }),
  };
  const whatsapp: any = {
    sendText: jest.fn(async (numero: string, texto: string) => {
      whats.push({ numero, texto });
      return { ok: true };
    }),
  };
  const svc = new ConferenciaMatrizService(prisma, gateway, push, whatsapp);
  return { svc, prisma, historico, sockets, pushes, whats, updates };
}

const lp = (extra: Record<string, any> = {}) => ({
  id: 'o1',
  wcOrderId: 950003197,
  wcOrderNumber: 'LP-003197',
  source: 'ecommerce',
  status: 'processing',
  totalAmount: 531.71,
  paidAt: new Date('2026-12-23T18:20:00Z'),
  customerName: 'Cliente Teste',
  customerPhone: '11999990000',
  shippingMethod: 'SEDEX',
  paymentInfo: JSON.stringify({ gateway: 'pagbank', method: 'pix' }),
  routingResult: null,
  conferidoMatrizEm: null,
  conferidoMatrizPor: null,
  conferenciaMatrizAvisadaEm: null,
  ...extra,
});

describe('ConferenciaMatrizService', () => {
  const envs = ['CONFERENCIA_MATRIZ', 'CONFERENCIA_MATRIZ_ACIMA_DE', 'CONFERENCIA_MATRIZ_WHATS', 'CONFERENCIA_ALERTA_WHATS', 'FRONTEND_URL'] as const;
  const antes: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of envs) {
      antes[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of envs) {
      if (antes[k] === undefined) delete process.env[k];
      else process.env[k] = antes[k];
    }
  });

  describe('aoPagar — a matriz é a PRIMEIRA a saber', () => {
    it('LP pago acima de R$ 499 → nota no histórico, toast (socket), push e WhatsApp pra matriz', async () => {
      process.env.CONFERENCIA_MATRIZ_WHATS = '(13) 99999-0001, 5513999990002';
      process.env.FRONTEND_URL = 'https://crm.lurdsplussize.com.br/, https://flowops-lite.vercel.app';
      const m = monta({ order: lp() });
      await expect(m.svc.aoPagar('o1')).resolves.toEqual({ avisado: true, motivo: 'avisado' });

      expect(m.historico).toHaveLength(1);
      expect(m.historico[0].note).toMatch(/^🔒 AGUARDANDO CONFERÊNCIA DA MATRIZ/);
      expect(m.historico[0].note).toContain('R$ 499,00');
      expect(m.historico[0].note).toContain('R$ 531,71');
      expect(m.historico[0].note).toContain('PIX');
      // 🚨 a nota de "aguardando" NÃO pode ter a marca — ela abriria a própria trava.
      expect(m.historico[0].note).not.toContain(MARCA_CONFERENCIA_MATRIZ);

      expect(m.sockets).toEqual([
        {
          evento: 'conferencia-matriz:pendente',
          payload: expect.objectContaining({ wcOrderId: 950003197, number: 'LP-003197', total: 531.71, pagamento: 'PIX' }),
        },
      ]);
      expect(m.pushes).toHaveLength(1);
      expect(m.pushes[0].title).toContain('LP-003197');
      expect(m.pushes[0].data.url).toBe('/pedidos/wc/950003197');

      expect(m.whats.map((w) => w.numero)).toEqual(['13999990001', '5513999990002']);
      expect(m.whats[0].texto).toContain('#LP-003197');
      expect(m.whats[0].texto).toContain('Nenhuma loja recebeu este pedido');
      expect(m.whats[0].texto).toContain('https://crm.lurdsplussize.com.br/pedidos/wc/950003197');
    });

    it('sem número configurado: avisa por socket/push e não tenta WhatsApp', async () => {
      const m = monta({ order: lp() });
      await m.svc.aoPagar('o1');
      expect(m.whats).toHaveLength(0);
      expect(m.sockets).toHaveLength(1);
    });

    it('cai no número da Conferência de Vendas quando não há o próprio', async () => {
      process.env.CONFERENCIA_ALERTA_WHATS = '13999990009';
      const m = monta({ order: lp() });
      await m.svc.aoPagar('o1');
      expect(m.whats.map((w) => w.numero)).toEqual(['13999990009']);
    });

    it('webhook reentregue → UM aviso só', async () => {
      const m = monta({ order: lp(), jaAvisado: true });
      await expect(m.svc.aoPagar('o1')).resolves.toEqual({ avisado: false, motivo: 'ja-avisado' });
      expect(m.historico).toHaveLength(0);
      expect(m.sockets).toHaveLength(0);
      expect(m.pushes).toHaveLength(0);
    });

    it('não avisa: abaixo do teto, outra origem, não pago, já conferido, já roteado', async () => {
      const casos = [
        { order: lp({ totalAmount: 499 }), motivo: 'nao-exige' },
        { order: lp({ source: 'pdv_online' }), motivo: 'nao-exige' },
        { order: lp({ paidAt: null }), motivo: 'nao-pago' },
        { order: lp({ conferidoMatrizEm: new Date() }), motivo: 'ja-conferido-ou-roteado' },
        { order: lp({ routingResult: '{}' }), motivo: 'ja-conferido-ou-roteado' },
      ];
      for (const c of casos) {
        const m = monta({ order: c.order });
        await expect(m.svc.aoPagar('o1')).resolves.toEqual({ avisado: false, motivo: c.motivo });
        expect(m.sockets).toHaveLength(0);
        expect(m.updates).toHaveLength(0);
      }
    });

    it('cartão parcelado aparece como "Cartão 3x"', async () => {
      const m = monta({ order: lp({ paymentInfo: JSON.stringify({ method: 'card', installments: 3 }) }) });
      await m.svc.aoPagar('o1');
      expect(m.historico[0].note).toContain('Cartão 3x');
    });

    it('avisarAoPagar() nunca lança, mesmo com o banco fora', async () => {
      const m = monta({ order: lp() });
      m.prisma.order.findUnique = jest.fn(async () => {
        throw new Error('banco fora');
      });
      expect(() => m.svc.avisarAoPagar('o1')).not.toThrow();
      await new Promise((r) => setTimeout(r, 0));
    });

    it('push e WhatsApp fora do ar não desfazem o aviso (a fila da tela continua mostrando)', async () => {
      process.env.CONFERENCIA_MATRIZ_WHATS = '13999990001';
      const m = monta({ order: lp() });
      (m.svc as any).push.sendToAdmins = jest.fn(async () => {
        throw new Error('vapid');
      });
      (m.svc as any).whatsapp.sendText = jest.fn(async () => {
        throw new Error('evolution fora');
      });
      await expect(m.svc.aoPagar('o1')).resolves.toEqual({ avisado: true, motivo: 'avisado' });
      expect(m.historico).toHaveLength(1);
    });
  });

  describe('liberar — a matriz conferiu', () => {
    it('carimba quem e quando, grava a nota ASSINADA com a marca e avisa as outras telas', async () => {
      const m = monta({ order: lp() });
      const r = await m.svc.liberar('o1', { userId: 'u-ok', nome: 'Taline' });
      expect(r).toMatchObject({ ok: true, jaEstava: false, conferidoPor: 'Taline', numero: 'LP-003197' });
      const carimbo = m.updates.find((u) => 'conferidoMatrizEm' in u.where);
      expect(carimbo.where).toEqual({ id: 'o1', conferidoMatrizEm: null });
      expect(carimbo.data.conferidoMatrizPor).toBe('Taline');
      expect(m.historico).toHaveLength(1);
      expect(m.historico[0].note.startsWith(`${MARCA_CONFERENCIA_MATRIZ}: Taline conferiu`)).toBe(true);
      expect(m.historico[0].note).toContain('LIBERADO');
      expect(m.historico[0].userId).toBe('u-ok');
      expect(m.sockets[0].evento).toBe('conferencia-matriz:liberado');
    });

    it('usuário de token velho (apagado) não derruba a nota — grava sem o id', async () => {
      const m = monta({ order: lp() });
      await m.svc.liberar('o1', { userId: 'u-sumiu', nome: 'Fulana' });
      expect(m.historico[0].userId).toBeNull();
      expect(m.historico[0].note).toContain('Fulana');
    });

    it('segundo clique devolve o carimbo que já existe, sem nota nova', async () => {
      const em = new Date('2026-12-29T20:00:00Z');
      const m = monta({ order: lp({ conferidoMatrizEm: em, conferidoMatrizPor: 'Taline' }) });
      const r = await m.svc.liberar('o1', { userId: 'u-ok', nome: 'Outra' });
      expect(r).toMatchObject({ jaEstava: true, conferidoPor: 'Taline', conferidoEm: em.toISOString() });
      expect(m.historico).toHaveLength(0);
      expect(m.updates).toHaveLength(0);
    });

    it('dois cliques ao mesmo tempo: quem perde a corrida não duplica a nota', async () => {
      const m = monta({ order: lp(), jaLiberado: true });
      const r = await m.svc.liberar('o1', { userId: 'u-ok', nome: 'Taline' });
      expect(r.jaEstava).toBe(true);
      expect(m.historico).toHaveLength(0);
    });

    it('pedido cancelado ou inexistente → recusa com frase', async () => {
      await expect(monta({ order: lp({ status: 'cancelled' }) }).svc.liberar('o1', { userId: null, nome: 'X' })).rejects.toThrow(/cancelado/);
      await expect(monta({}).svc.liberar('o1', { userId: null, nome: 'X' })).rejects.toThrow(/não encontrado/);
    });
  });

  describe('pendentes — a fila da tela', () => {
    it('pede ao banco só LP pago, acima do teto, sem carimbo, sem rota, sem card e sem a nota antiga', async () => {
      const m = monta();
      m.prisma.order.findMany = jest.fn(async () => [
        lp(),
        // O banco compara Float; quem decide é a régua em centavos.
        lp({ id: 'o2', wcOrderId: 2, wcOrderNumber: 'LP-2', totalAmount: 499.0000001 }),
      ]);
      const r = await m.svc.pendentes();
      const where = m.prisma.order.findMany.mock.calls[0][0].where;
      expect(where).toMatchObject({
        source: 'ecommerce',
        paidAt: { not: null },
        conferidoMatrizEm: null,
        routingResult: null,
        totalAmount: { gt: 499 },
        pickOrders: { none: {} },
        history: { none: { note: { contains: MARCA_CONFERENCIA_MATRIZ } } },
      });
      expect(r.ligada).toBe(true);
      expect(r.pedidos.map((p) => p.number)).toEqual(['LP-003197']);
      expect(r.pedidos[0]).toMatchObject({ wcOrderId: 950003197, total: 531.71, pagamento: 'PIX' });
    });

    it('trava desligada → fila vazia sem tocar o banco', async () => {
      process.env.CONFERENCIA_MATRIZ = '0';
      const m = monta();
      m.prisma.order.findMany = jest.fn();
      await expect(m.svc.pendentes()).resolves.toEqual({ ligada: false, teto: 499, pedidos: [] });
      expect(m.prisma.order.findMany).not.toHaveBeenCalled();
    });
  });
});
