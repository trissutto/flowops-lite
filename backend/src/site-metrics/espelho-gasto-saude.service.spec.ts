import {
  EspelhoGastoSaudeService,
  FALHAS_PARA_PARADO,
  espelhoParado,
  motivoDaFalha,
  SaudeDoEspelho,
} from './espelho-gasto-saude.service';

/**
 * O VIGIA DO ESPELHO DE GASTO (06/12/2026).
 *
 * O token do Meta venceu em 15/10 e o espelho ficou 52 dias sem linha nova,
 * com a tela tratando o Meta como coberto. Estes testes travam as três coisas
 * que teriam evitado isso: a régua de "parado", o aviso no degrau certo e o
 * estado gravado em `app_config` (memória de processo não sobrevive a deploy).
 */
describe('espelhoParado — a régua única da tela e do alarme', () => {
  const agora = Date.parse('2026-12-06T15:00:00Z');
  const s = (over: Partial<SaudeDoEspelho>): SaudeDoEspelho => ({
    ultimoSucessoEm: null,
    ultimaFalhaEm: '2026-12-06T14:07:00Z',
    ultimoErro: 'x',
    falhasSeguidas: FALHAS_PARA_PARADO,
    ...over,
  });

  it('uma falha solta não é espelho parado — é a API de terceiro tremendo', () => {
    expect(espelhoParado(s({ falhasSeguidas: 1 }), agora)).toBe(false);
    expect(espelhoParado(s({ falhasSeguidas: FALHAS_PARA_PARADO - 1 }), agora)).toBe(false);
  });

  it('três falhas seguidas e recentes = parado', () => {
    expect(espelhoParado(s({}), agora)).toBe(true);
    expect(espelhoParado(s({ falhasSeguidas: 1250 }), agora)).toBe(true);
  });

  /**
   * Env removida do Railway: o cron para de rodar e o estado gravado vira
   * história. Sem este corte o push tocaria todo dia pra sempre.
   */
  it('falha velha (coleta parou de RODAR) não conta como parado', () => {
    expect(espelhoParado(s({ ultimaFalhaEm: '2026-12-06T10:07:00Z' }), agora)).toBe(false);
  });

  it('sem estado gravado não acusa nada', () => {
    expect(espelhoParado(null, agora)).toBe(false);
  });
});

describe('motivoDaFalha — o erro da API em palavra que muda a ação', () => {
  it('reconhece o token vencido do Meta (o caso de 15/10/2026)', () => {
    const erro =
      'Error: Meta 400 na conta 613189030710755: {"error":{"message":"Error validating access token: ' +
      'Session has expired on Thursday, 15-Oct-26","type":"OAuthException","code":190,"error_subcode":463}}';
    expect(motivoDaFalha(erro)).toBe('token vencido ou revogado');
  });

  it('reconhece o refresh token revogado do Google', () => {
    expect(motivoDaFalha('Error: OAuth 400: {"error":"invalid_grant"}')).toBe('token vencido ou revogado');
  });

  it('não chama de token o que é rede', () => {
    expect(motivoDaFalha('TypeError: fetch failed')).toBe('a API não respondeu');
    expect(motivoDaFalha(null)).toBe('a coleta está dando erro');
  });
});

describe('EspelhoGastoSaudeService', () => {
  const montar = (inicial?: SaudeDoEspelho) => {
    const banco = new Map<string, string>();
    if (inicial) banco.set('espelho.gasto.meta', JSON.stringify(inicial));
    const prisma = {
      appConfig: {
        findUnique: jest.fn(async ({ where }: any) =>
          banco.has(where.key) ? { key: where.key, valueJson: banco.get(where.key) } : null,
        ),
        upsert: jest.fn(async ({ where, create }: any) => {
          banco.set(where.key, create.valueJson);
        }),
      },
      $queryRawUnsafe: jest.fn(async () => [{ ultimo: new Date('2026-10-15T00:00:00.000Z') }]),
    };
    const push = { sendToAdmins: jest.fn(async () => ({ sent: 1, failed: 0 })) };
    const whats = { sendText: jest.fn(async () => ({ ok: true })) };
    const service = new EspelhoGastoSaudeService(prisma as any, push as any, whats as any);
    const estado = () => JSON.parse(banco.get('espelho.gasto.meta') || 'null') as SaudeDoEspelho | null;
    return { service, prisma, push, whats, estado };
  };

  it('avisa UMA vez, no degrau em que vira parado — não a cada hora', async () => {
    const { service, push, estado } = montar();
    await service.registrarFalha('meta', 'OAuthException code 190');
    await service.registrarFalha('meta', 'OAuthException code 190');
    expect(push.sendToAdmins).not.toHaveBeenCalled();

    await service.registrarFalha('meta', 'OAuthException code 190');
    expect(push.sendToAdmins).toHaveBeenCalledTimes(1);
    expect(estado()?.falhasSeguidas).toBe(3);

    await service.registrarFalha('meta', 'OAuthException code 190');
    expect(push.sendToAdmins).toHaveBeenCalledTimes(1);
  });

  it('o aviso diz a plataforma, desde quando e o motivo — e o dia não escorrega pro anterior', async () => {
    const { service, push } = montar();
    for (let i = 0; i < 3; i++) await service.registrarFalha('meta', '"type":"OAuthException","code":190');
    const [payload] = (push.sendToAdmins as jest.Mock).mock.calls[0];
    expect(payload.title).toBe('Gasto do Meta parou de chegar');
    // MAX(dia) = 2026-10-15 (DATE, meia-noite UTC): em Brasília tem que sair 15/10, não 14/10.
    expect(payload.body).toContain('desde 15/10/2026');
    expect(payload.body).toContain('token vencido ou revogado');
    expect(payload.tag).toBe('espelho-gasto-meta');
  });

  it('sucesso zera a contagem e a tela volta a confiar no espelho', async () => {
    const { service, estado } = montar();
    for (let i = 0; i < 3; i++) await service.registrarFalha('meta', 'x');
    expect(await service.parado('meta')).toMatchObject({ motivo: 'a coleta está dando erro' });

    await service.registrarSucesso('meta');
    expect(estado()?.falhasSeguidas).toBe(0);
    expect(await service.parado('meta')).toBeNull();
  });

  it('o cron diário repete o aviso enquanto continuar parado, e cala quando está de pé', async () => {
    const parado = montar({
      ultimoSucessoEm: null,
      ultimaFalhaEm: new Date().toISOString(),
      ultimoErro: 'OAuthException',
      falhasSeguidas: 40,
    });
    await parado.service.vigiar();
    expect(parado.push.sendToAdmins).toHaveBeenCalledTimes(1);

    const dePe = montar({
      ultimoSucessoEm: new Date().toISOString(),
      ultimaFalhaEm: null,
      ultimoErro: null,
      falhasSeguidas: 0,
    });
    await dePe.service.vigiar();
    expect(dePe.push.sendToAdmins).not.toHaveBeenCalled();
  });

  /** Vigia que derruba a coleta é pior que o problema que ele vigia. */
  it('nunca lança, nem com o banco fora', async () => {
    const prisma = {
      appConfig: {
        findUnique: jest.fn(async () => { throw new Error('banco fora'); }),
        upsert: jest.fn(async () => { throw new Error('banco fora'); }),
      },
      $queryRawUnsafe: jest.fn(async () => { throw new Error('banco fora'); }),
    };
    const service = new EspelhoGastoSaudeService(prisma as any, { sendToAdmins: jest.fn() } as any, { sendText: jest.fn() } as any);
    await expect(service.registrarFalha('meta', 'x')).resolves.toBeUndefined();
    await expect(service.registrarSucesso('google')).resolves.toBeUndefined();
    await expect(service.parado('meta')).resolves.toBeNull();
    await expect(service.vigiar()).resolves.toBeUndefined();
  });
});
