import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { contasDeLoja, contasEcommerce } from '../common/contas-de-anuncio';
import { EspelhoGastoSaudeService } from './espelho-gasto-saude.service';

/**
 * Fatia `desde..ate` ('YYYY-MM-DD', as duas pontas inclusas) em janelas de até
 * `tamanho` dias, em ordem. Pura, pra ter teste.
 *
 * Existe por causa da RECOLETA: o cron pede 7 dias e cabe numa chamada, mas
 * quem volta 50 dias pra tapar buraco de token vencido pediria milhares de
 * linhas de uma vez — resposta lenta do Meta e estouro do timeout de 30s.
 */
export function janelasDeDias(
  desde: string,
  ate: string,
  tamanho = 7,
): Array<{ desde: string; ate: string }> {
  const dia = (s: string) => new Date(`${s}T00:00:00.000Z`).getTime();
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const UM_DIA = 86_400_000;
  const fim = dia(ate);
  const passo = Math.max(1, Math.floor(tamanho));
  const out: Array<{ desde: string; ate: string }> = [];
  for (let ini = dia(desde); ini <= fim; ini += passo * UM_DIA) {
    out.push({ desde: iso(ini), ate: iso(Math.min(ini + (passo - 1) * UM_DIA, fim)) });
  }
  return out;
}

/**
 * A coleta terminou, mas uma ou mais contas falharam. Carrega QUAIS, pra quem
 * chama poder separar "o e-commerce parou" de "a conta das lojas parou" — a
 * mensagem em texto continua igual, é ela que volta no sync manual.
 */
export class ColetaParcialError extends Error {
  constructor(
    readonly gravadas: number,
    /** conta → erro (já cortado). */
    readonly falhas: ReadonlyMap<string, string>,
  ) {
    super(
      `${gravadas} linha(s) gravada(s), mas ${falhas.size} conta(s) falharam: ` +
        [...falhas.values()].join(' | '),
    );
    this.name = 'ColetaParcialError';
  }
}

/**
 * Reparte as falhas da coleta entre os dois grupos de conta. Pura, pra ter
 * teste. `null` = aquele grupo coletou inteiro.
 *
 * Existe por causa de 15/12/2026: a conta das lojas respondia 403 (token sem
 * acesso a ela) e isso carimbava o Meta INTEIRO como parado — a tela escondia
 * o ROAS do e-commerce, cujo gasto estava chegando certinho toda hora.
 *
 * Só entra o erro das contas DO grupo, sem o "N linha(s) gravada(s)" da frente:
 * quem classifica o motivo (`motivoDaFalha`) procura 401/403/429 no texto, e
 * uma coleta de 403 linhas não pode virar "sem permissão".
 */
export function falhasPorGrupo(
  falhas: ReadonlyMap<string, string>,
  ecommerce: readonly string[],
  loja: readonly string[],
): { ecommerce: string | null; loja: string | null } {
  const juntar = (contas: readonly string[]) => {
    const erros = contas.filter((c) => falhas.has(c)).map((c) => falhas.get(c) as string);
    return erros.length ? erros.join(' | ') : null;
  };
  return { ecommerce: juntar(ecommerce), loja: juntar(loja) };
}

/**
 * O GASTO DE ANÚNCIO, ESPELHADO NO POSTGRES.
 *
 * A tela de conversão sabia quanto ENTROU (pedido pago, com `utm_id`) e não
 * sabia quanto SAIU. Sem o gasto não existe ROAS, e sem ROAS a cascata
 * responde "quantas pessoas" quando a pergunta é "quanto isso me deu".
 *
 * ── POR QUE ESPELHAR EM VEZ DE CHAMAR NA HORA ──
 *
 * Mesmo princípio do espelho Wincred: API de terceiro no caminho de render é
 * tela que trava quando o terceiro treme. Aqui é pior que o Wincred — o token
 * expira sozinho (já aconteceu com o da Live) e o rate limit do Meta é por
 * app. O cron traz, o Postgres serve.
 *
 * ── A CHAVE É O ID DA CAMPANHA ──
 *
 * `campaign.id` ↔ `Order.utmId`. Nunca o nome: nome é renomeado, chega
 * codificado duas vezes na URL do Meta e às vezes vem como número no
 * `utm_campaign`. Consequência boa: o NOME que a tela mostra passa a vir
 * daqui, da API, então rótulo torto no UTM deixa de sujar o relatório.
 *
 * ── DESLIGADO SEM TOKEN, E EM SILÊNCIO ──
 *
 * Sem `META_ADS_TOKEN` o cron não roda e a tela mostra "gasto não
 * configurado" em vez de ROAS zerado. Zero é uma afirmação; ausência é outra
 * coisa, e confundir as duas foi o que já custou caro nesta mesma tela.
 */
@Injectable()
export class MetaAdsService {
  private readonly logger = new Logger(MetaAdsService.name);
  private readonly graph = 'https://graph.facebook.com/v19.0';

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly saude: EspelhoGastoSaudeService,
  ) {}

  private token(): string | null {
    return this.config.get<string>('META_ADS_TOKEN')?.trim() || null;
  }

  /**
   * Tudo que o espelho coleta: e-commerce + loja física.
   *
   * As duas listas e o porquê da separação estão em `common/contas-de-anuncio.ts`
   * — a MESMA régua que a tela de ROAS usa pra excluir as de loja. `Set` porque
   * a mesma conta nas duas envs viraria upsert duplicado.
   */
  private todasAsContas(): string[] {
    return [
      ...new Set([
        ...contasEcommerce(this.config.get<string>('META_ADS_CONTAS')),
        ...contasDeLoja(this.config.get<string>('META_ADS_CONTAS_LOJA')),
      ]),
    ];
  }

  configurado(): boolean {
    return Boolean(this.token() && this.todasAsContas().length);
  }

  /**
   * Cron de hora em hora. Recolhe HOJE e os 6 dias anteriores: o Meta
   * reprocessa atribuição por vários dias, então o gasto de ontem ainda muda
   * amanhã — recoletar é mais barato que conviver com número velho.
   *
   * `WINCRED_MIRROR_CRON_ENABLED` não vale aqui de propósito: são espelhos
   * diferentes, e amarrar um no outro faria desligar o Wincred apagar o ROAS.
   */
  @Cron('7 * * * *')
  async cronColeta(): Promise<void> {
    if (!this.configurado()) return;
    // Conta nas duas envs conta como e-commerce (é o que entra no ROAS).
    const ecommerce = contasEcommerce(this.config.get<string>('META_ADS_CONTAS'));
    const loja = contasDeLoja(this.config.get<string>('META_ADS_CONTAS_LOJA')).filter(
      (c) => !ecommerce.includes(c),
    );
    let erroEcommerce: string | null = null;
    let erroLoja: string | null = null;
    try {
      const n = await this.coletar(7);
      this.logger.log(`gasto de anúncio atualizado: ${n} linha(s)`);
    } catch (err) {
      // NUNCA lança: relatório sem gasto é pior que relatório, mas derrubar o
      // processo por causa de métrica é inaceitável.
      this.logger.error(`falha ao coletar gasto do Meta: ${String(err)}`);
      if (err instanceof ColetaParcialError) {
        ({ ecommerce: erroEcommerce, loja: erroLoja } = falhasPorGrupo(err.falhas, ecommerce, loja));
      } else {
        // Erro que não é de conta nenhuma (não deveria existir — `coletar`
        // embrulha tudo): na dúvida, os dois grupos ficam sem saber.
        erroEcommerce = erroLoja = String(err);
      }
    }
    // O log acima ninguém lê de hora em hora — foi assim que o token vencido
    // em 15/10/2026 passou 52 dias sem ninguém saber. O carimbo vai pra
    // `app_config`, e de lá pra tela e pro push (`espelho-gasto-saude`).
    //
    // UM CARIMBO POR GRUPO (15/12/2026): a tela de ROAS só usa as contas de
    // e-commerce; a de loja alimenta o custo por contato do quadro de lojas.
    // Conta de loja sem acesso avisa no quadro DELA e não apaga o ROAS do site.
    if (ecommerce.length) {
      if (erroEcommerce) await this.saude.registrarFalha('meta', erroEcommerce);
      else await this.saude.registrarSucesso('meta');
    }
    if (loja.length) {
      if (erroLoja) await this.saude.registrarFalha('meta_loja', erroLoja);
      else await this.saude.registrarSucesso('meta_loja');
    }
  }

  /**
   * Puxa `dias` dias (contando hoje) de todas as contas configuradas.
   *
   * Em janelas de 7 dias (`janelasDeDias`): o cron continua sendo UMA chamada
   * por conta, e a recoleta longa (`POST site-metrics/meta-ads/sync?dias=60`)
   * vira várias chamadas pequenas em vez de uma que estoura.
   */
  async coletar(dias = 7): Promise<number> {
    const token = this.token();
    if (!token) return 0;

    const desde = this.diaSP(-Math.max(0, dias - 1));
    const ate = this.diaSP(0);
    let gravadas = 0;

    // UMA CONTA COM DEFEITO NÃO TRAVA AS OUTRAS (06/12/2026). O token novo do
    // usuário do sistema não tinha acesso à conta das lojas: o Meta devolvia
    // 403 nela e o laço morria ali — a recoleta de 60 dias gravou UMA janela
    // do e-commerce e parou, com as outras sete esperando atrás de uma conta
    // que não tem nada a ver com elas. Agora cada conta falha sozinha, as
    // outras seguem, e o erro SOBE no fim dizendo quem falhou e quanto entrou
    // — o cron continua carimbando falha e o alarme continua tocando.
    // Conta que falhou não é tentada de novo nas janelas seguintes: 403 de
    // permissão não se cura em 2 segundos, e repetir só gasta cota da API.
    const falhas = new Map<string, string>();
    for (const janela of janelasDeDias(desde, ate, 7)) {
      for (const conta of this.todasAsContas()) {
        if (falhas.has(conta)) continue;
        try {
          gravadas += await this.gravarContaNaJanela(conta, janela.desde, janela.ate, token);
        } catch (err) {
          falhas.set(conta, String(err).slice(0, 300));
        }
      }
    }
    if (falhas.size) throw new ColetaParcialError(gravadas, falhas);
    return gravadas;
  }

  /** Busca e grava UMA janela de UMA conta. Erro do Meta sobe pro `coletar`. */
  private async gravarContaNaJanela(
    conta: string,
    desde: string,
    ate: string,
    token: string,
  ): Promise<number> {
    let gravadas = 0;

    const linhas = await this.buscarConta(conta, desde, ate, token);
    for (const l of linhas) {
      await (this.prisma as any).metaAdsGastoDia.upsert({
        where: {
          contaId_campanhaId_dia: { contaId: conta, campanhaId: l.campanhaId, dia: l.dia },
        },
        create: { contaId: conta, ...l },
        update: {
          campanhaNome: l.campanhaNome,
          gasto: l.gasto,
          impressoes: l.impressoes,
          cliques: l.cliques,
          chegadas: l.chegadas,
        },
      });
      gravadas += 1;
    }
    return gravadas;
  }

  /** 'YYYY-MM-DD' de hoje+offset no fuso da loja, não em UTC. */
  private diaSP(offset: number): string {
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' });
    return fmt.format(new Date(Date.now() + offset * 86_400_000));
  }

  private async buscarConta(
    conta: string,
    desde: string,
    ate: string,
    token: string,
  ): Promise<Array<{
    campanhaId: string; campanhaNome: string | null; dia: Date;
    gasto: number; impressoes: number; cliques: number; chegadas: number;
  }>> {
    const base: Record<string, string> = {
      level: 'campaign',
      // `time_increment=1` devolve UMA linha por campanha POR DIA — sem isso
      // vem o período somado e não dá pra cruzar com o filtro De/Até da tela.
      time_increment: '1',
      time_range: JSON.stringify({ since: desde, until: ate }),
      fields: 'campaign_id,campaign_name,spend,impressions,clicks,actions',
      limit: '500',
      access_token: token,
    };

    // O Meta PAGINA: passou de `limit` linhas, o resto vem na página seguinte.
    // Ler só a primeira era cortar o período calado — conta com muitas
    // campanhas perderia os últimos dias da janela sem erro nenhum. O teto de
    // páginas é só freio de laço infinito; estourar é erro, não corte.
    //
    // Da resposta só se reaproveita o CURSOR (`paging.cursors.after`), nunca a
    // URL pronta de `paging.next`: a URL seguinte é sempre montada aqui, com o
    // nosso host e o nosso token. Seguir uma URL que veio no corpo da resposta
    // seria mandar o token pra onde a resposta mandasse.
    const dados: any[] = [];
    let depois: string | null = null;
    for (let pagina = 0; ; pagina += 1) {
      if (pagina >= 40) {
        throw new Error(`Meta devolveu mais de 40 páginas na conta ${conta} (${desde}..${ate})`);
      }
      const params = new URLSearchParams(depois ? { ...base, after: depois } : base);
      const url = `${this.graph}/act_${conta}/insights?${params}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) {
        const corpo = await res.text().catch(() => '');
        throw new Error(`Meta ${res.status} na conta ${conta}: ${corpo.slice(0, 300)}`);
      }
      const json = (await res.json()) as {
        data?: any[];
        paging?: { next?: string; cursors?: { after?: string } };
      };
      dados.push(...(json.data || []));
      // `next` só diz SE há mais; o endereço não é usado.
      depois = json.paging?.next ? json.paging.cursors?.after || null : null;
      if (!depois) break;
    }

    return dados.map((d) => ({
      campanhaId: String(d.campaign_id),
      campanhaNome: d.campaign_name ? String(d.campaign_name).slice(0, 200) : null,
      // `date_start` vem 'YYYY-MM-DD'; `new Date()` disso é meia-noite UTC, que
      // é o que a coluna `@db.Date` guarda. Nada de fuso aqui — o dia já foi
      // recortado pelo Meta no fuso da CONTA.
      dia: new Date(`${d.date_start}T00:00:00.000Z`),
      gasto: Number(d.spend) || 0,
      impressoes: Number(d.impressions) || 0,
      cliques: Number(d.clicks) || 0,
      chegadas: this.acao(d.actions, 'landing_page_view'),
    }));
  }

  /** Lê um tipo de ação do array `actions` do insights. */
  private acao(actions: any, tipo: string): number {
    if (!Array.isArray(actions)) return 0;
    const hit = actions.find((a) => a?.action_type === tipo);
    return Number(hit?.value) || 0;
  }
}
