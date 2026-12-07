import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { PushService } from '../push/push.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';

/**
 * A SAÚDE DOS ESPELHOS DE GASTO — porque o do Meta ficou 52 dias parado e a
 * tela continuou fazendo conta.
 *
 * ── O QUE ACONTECEU (achado em 06/12/2026) ──
 *
 * O `META_ADS_TOKEN` venceu em **15/10/2026** (OAuthException 190/463). O cron
 * de hora em hora passou a falhar, e fazia o que foi desenhado pra fazer:
 * logava o erro e seguia — métrica não derruba processo. Só que ninguém lê o
 * log do Railway de hora em hora, e a tela de conversão perguntava apenas "tem
 * token configurado?" (`configurado()`), não "o token FUNCIONA?". Resultado:
 * 52 dias de `meta_ads_gasto_dia` sem linha nova, com a tela tratando o Meta
 * como plataforma coberta — campanha nova do Meta saía com gasto ZERO, e a
 * pílula "Tudo" dividia a receita das duas plataformas pelo gasto de uma.
 *
 * É a mesma doença do token da live (`meta-token-watchdog.service.ts`):
 * degradar com elegância é certo, degradar em SEGREDO não.
 *
 * ── O QUE ESTE SERVIÇO FAZ ──
 *
 * 1. Cada coleta (Meta e Google) carimba aqui se deu certo ou errado. O estado
 *    mora em `app_config` — sobrevive a deploy, e deploy é justamente quando a
 *    memória do processo some.
 * 2. Três falhas SEGUIDAS = espelho parado. Uma falha solta é a API de
 *    terceiro tremendo; três horas seguidas é credencial morta.
 * 3. Parado, a tela para de fingir: `gastoConfigurado` daquela plataforma vira
 *    `false` (some o ROAS, que é o que já acontece com plataforma sem
 *    credencial) e `gastoParado` diz desde quando e por quê.
 * 4. E a informação vai atrás da pessoa: push pros admins na hora em que o
 *    espelho vira "parado", e de novo todo dia às 10h20 enquanto continuar.
 *
 * Nunca lança. Vigia que derruba o que vigia é pior que o problema.
 */

export type PlataformaDeGasto = 'meta' | 'google';

export interface SaudeDoEspelho {
  ultimoSucessoEm: string | null;
  ultimaFalhaEm: string | null;
  ultimoErro: string | null;
  falhasSeguidas: number;
}

/** O que a tela recebe quando o espelho está parado. `null` = está de pé. */
export interface EspelhoParado {
  /** ISO do último dado bom que temos (coleta ou dia gravado). Pode faltar. */
  desde: string | null;
  motivo: string;
}

/** Falhas seguidas (o cron é de hora em hora) até o espelho contar como parado. */
export const FALHAS_PARA_PARADO = 3;

/**
 * Até quando uma falha gravada ainda fala do PRESENTE. O cron carimba de hora
 * em hora; se a última falha tem mais de 3h é porque a coleta parou de RODAR
 * (env removida, integração desligada) — e aí o estado gravado é história, não
 * alarme. Sem isto, tirar o token do Railway deixaria o push tocando pra sempre.
 */
const FALHA_VALE_POR_MS = 3 * 60 * 60 * 1000;

const VAZIO: SaudeDoEspelho = {
  ultimoSucessoEm: null,
  ultimaFalhaEm: null,
  ultimoErro: null,
  falhasSeguidas: 0,
};

/** Está parado AGORA? Função pura — a régua única da tela e do alarme. */
export function espelhoParado(s: SaudeDoEspelho | null, agora = Date.now()): boolean {
  if (!s || s.falhasSeguidas < FALHAS_PARA_PARADO || !s.ultimaFalhaEm) return false;
  const quando = Date.parse(s.ultimaFalhaEm);
  return Number.isFinite(quando) && agora - quando <= FALHA_VALE_POR_MS;
}

/**
 * O erro da API em uma frase que o dono entende. O texto cru (JSON do Graph,
 * stack do fetch) fica no log; aqui só o que muda a AÇÃO: token vencido pede
 * token novo, o resto pede olhar o log.
 */
export function motivoDaFalha(erro: string | null): string {
  const e = String(erro || '');
  if (/OAuthException|"code":\s*190|invalid_grant|UNAUTHENTICATED|expired|\b401\b/i.test(e)) {
    return 'token vencido ou revogado';
  }
  if (/\b403\b|PERMISSION_DENIED|permission/i.test(e)) return 'sem permissão na conta de anúncio';
  if (/\b429\b|rate limit|RESOURCE_EXHAUSTED|#17\b|#4\b/i.test(e)) return 'limite de chamadas da API';
  if (/timeout|aborted|ECONN|ENOTFOUND|fetch failed/i.test(e)) return 'a API não respondeu';
  return 'a coleta está dando erro';
}

const NOME: Record<PlataformaDeGasto, string> = { meta: 'Meta', google: 'Google' };
const TABELA: Record<PlataformaDeGasto, string> = {
  meta: 'meta_ads_gasto_dia',
  google: 'google_ads_gasto_dia',
};
const chave = (p: PlataformaDeGasto) => `espelho.gasto.${p}`;

@Injectable()
export class EspelhoGastoSaudeService {
  private readonly logger = new Logger(EspelhoGastoSaudeService.name);
  /** A tela chama a cada abertura do relatório; o estado muda de hora em hora. */
  private cache = new Map<PlataformaDeGasto, { em: number; valor: EspelhoParado | null }>();
  private static readonly CACHE_MS = 60_000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly push: PushService,
    private readonly whats: WhatsappService,
  ) {}

  /** A coleta deu certo — zera a contagem. */
  async registrarSucesso(p: PlataformaDeGasto): Promise<void> {
    try {
      const antes = await this.ler(p);
      await this.gravar(p, {
        ...antes,
        ultimoSucessoEm: new Date().toISOString(),
        falhasSeguidas: 0,
      });
      if (antes.falhasSeguidas >= FALHAS_PARA_PARADO) {
        this.logger.log(`[espelho-gasto] ${NOME[p]} voltou a coletar`);
      }
    } catch (e: any) {
      this.logger.warn(`[espelho-gasto] não gravei o sucesso do ${NOME[p]}: ${e?.message || e}`);
    }
  }

  /** A coleta falhou — conta, e avisa na hora em que vira "parado". */
  async registrarFalha(p: PlataformaDeGasto, erro: unknown): Promise<void> {
    try {
      const antes = await this.ler(p);
      const agora: SaudeDoEspelho = {
        ...antes,
        ultimaFalhaEm: new Date().toISOString(),
        ultimoErro: String(erro).slice(0, 500),
        falhasSeguidas: antes.falhasSeguidas + 1,
      };
      await this.gravar(p, agora);
      // Só no degrau exato: avisar a cada hora seria o alarme que ensina a
      // ignorar alarme. Depois disso quem repete é o cron diário.
      if (agora.falhasSeguidas === FALHAS_PARA_PARADO) await this.avisar(p, agora);
    } catch (e: any) {
      this.logger.warn(`[espelho-gasto] não gravei a falha do ${NOME[p]}: ${e?.message || e}`);
    }
  }

  /**
   * Pra tela: `null` = de pé; senão, desde quando e por quê. Erro ao LER o
   * estado devolve `null` de propósito — este é o vigia, não o dado: se ele
   * tropeça, a tela segue como era antes dele existir, em vez de sumir com o
   * ROAS por causa de um problema que não é do espelho.
   */
  async parado(p: PlataformaDeGasto): Promise<EspelhoParado | null> {
    const guardado = this.cache.get(p);
    if (guardado && Date.now() - guardado.em < EspelhoGastoSaudeService.CACHE_MS) {
      return guardado.valor;
    }
    let valor: EspelhoParado | null = null;
    try {
      const s = await this.ler(p);
      if (espelhoParado(s)) {
        valor = {
          desde: s.ultimoSucessoEm ?? (await this.ultimoDiaGravado(p)),
          motivo: motivoDaFalha(s.ultimoErro),
        };
      }
    } catch (e: any) {
      this.logger.warn(`[espelho-gasto] não li o estado do ${NOME[p]}: ${e?.message || e}`);
    }
    this.cache.set(p, { em: Date.now(), valor });
    return valor;
  }

  /** 10h20 de Brasília (o Railway roda em UTC). Repete enquanto estiver parado. */
  @Cron('20 13 * * *', { name: 'espelho-gasto-vigia' })
  async vigiar(): Promise<void> {
    for (const p of ['meta', 'google'] as const) {
      try {
        const s = await this.ler(p);
        if (espelhoParado(s)) await this.avisar(p, s);
      } catch (e: any) {
        this.logger.warn(`[espelho-gasto] vigia do ${NOME[p]} falhou: ${e?.message || e}`);
      }
    }
  }

  private async avisar(p: PlataformaDeGasto, s: SaudeDoEspelho): Promise<void> {
    const desde = s.ultimoSucessoEm ?? (await this.ultimoDiaGravado(p).catch(() => null));
    const desdeTxt = desde
      ? ` desde ${new Date(desde).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`
      : '';
    const motivo = motivoDaFalha(s.ultimoErro);
    const titulo = `Gasto do ${NOME[p]} parou de chegar`;
    const corpo =
      `O sistema não recebe o gasto dos anúncios do ${NOME[p]}${desdeTxt} (${motivo}). ` +
      `A tela de conversão fica sem ROAS do ${NOME[p]} até a credencial ser trocada no Railway.`;

    this.logger.error(`[espelho-gasto] ${titulo}: ${corpo} | erro: ${s.ultimoErro}`);

    // `tag` fixa por plataforma: o aviso de amanhã SUBSTITUI o de hoje.
    await this.push
      .sendToAdmins({
        title: titulo,
        body: corpo,
        tag: `espelho-gasto-${p}`,
        requireInteraction: true,
        data: { url: '/retaguarda/cliques-lojas' },
      })
      .catch((e: any) => this.logger.warn(`[espelho-gasto] push não saiu: ${e?.message || e}`));

    // Mesmo destino do alarme de conversão do Google — quem cuida de um cuida
    // do outro. Sem a env, fica só o push e o log.
    const destinos = String(
      process.env.ALERTA_ANUNCIOS_WHATS || process.env.GOOGLE_ADS_ALERTA_WHATS || '',
    )
      .split(',')
      .map((n) => n.replace(/\D/g, ''))
      .filter((n) => n.length >= 10);
    for (const numero of destinos) {
      await this.whats
        .sendText(numero, `🚨 ${titulo.toUpperCase()}\n\n${corpo}`)
        .catch((e: any) => this.logger.warn(`[espelho-gasto] WhatsApp não saiu: ${e?.message || e}`));
    }
  }

  /** O último dia que TEM linha no espelho — a melhor pista de "desde quando". */
  private async ultimoDiaGravado(p: PlataformaDeGasto): Promise<string | null> {
    // Nome de tabela vem do mapa fixo acima, nunca de fora.
    const r = await this.prisma.$queryRawUnsafe<Array<{ ultimo: Date | null }>>(
      `SELECT MAX(dia) AS ultimo FROM ${TABELA[p]}`,
    );
    const d = r[0]?.ultimo;
    if (!d) return null;
    // A coluna é DATE: chega como meia-noite UTC, que em Brasília ainda é o dia
    // ANTERIOR. Meio-dia UTC cai no mesmo dia nos dois fusos — quem formata a
    // data (tela e push) não precisa saber que isto veio de um DATE.
    return `${new Date(d).toISOString().slice(0, 10)}T12:00:00.000Z`;
  }

  private async ler(p: PlataformaDeGasto): Promise<SaudeDoEspelho> {
    const linha = await (this.prisma as any).appConfig.findUnique({ where: { key: chave(p) } });
    if (!linha?.valueJson) return { ...VAZIO };
    try {
      return { ...VAZIO, ...JSON.parse(linha.valueJson) };
    } catch {
      return { ...VAZIO };
    }
  }

  private async gravar(p: PlataformaDeGasto, s: SaudeDoEspelho): Promise<void> {
    this.cache.delete(p);
    await (this.prisma as any).appConfig.upsert({
      where: { key: chave(p) },
      create: { key: chave(p), valueJson: JSON.stringify(s) },
      update: { valueJson: JSON.stringify(s) },
    });
  }
}
