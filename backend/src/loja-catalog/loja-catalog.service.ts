import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { refBaseOf } from '../common/ref-base';
import { avisarVitrine } from '../common/avisar-vitrine';
import { limparNomeVitrine, nomeDaDescricaoErp } from './nome-vitrine';
import { classificarPorNome } from './classificacao-por-nome';
import {
  chaveDaCor,
  chaveOrdemNovidade,
  decidirNovidade,
  decidirNovidadeDaPeca,
  recortarCoresDaNovidade,
} from '../common/novidade-do-site';
import type { RegraCampanha } from '../common/promo-por-termo';
import { PromoCampanhaService } from '../promo-config/promo-campanha.service';
import { EventLoopService } from '../health/event-loop.service';
import { SQL_SO_QUEM_SEPARA } from '../common/loja-sem-separacao';
import { sqlDisponivel, sqlReservadoPorSku } from '../common/estoque-reservado';
import { coresDoFeed, tamanhosDoFeed } from '../common/atributos-do-feed';
import { fotosVivas } from '../common/foto-viva';
import { veredictoDaGrade, gradeLiberada } from '../common/grade-furada';
import { casaBusca } from '../common/busca-texto';
import { montarLookDaPagina } from '../common/look-por-cor';
import { ordenarGradeDaCategoria } from '../common/ordem-por-subcategoria';

/**
 * CATÁLOGO DO E-COMMERCE (sprint 008) — ERP é a fonte da verdade.
 *
 * Uma "peça" do site = uma REF. As variações (cor × tamanho) são as linhas
 * do ERP com aquela REF. Nada é duplicado:
 *
 *   preço, grade, cor, EAN, NCM, marca  → wincred_produtos  (espelho do ERP)
 *   estoque por loja                    → wincred_estoque   (espelho, hora em hora)
 *   nome, descrição, SEO, coleção       → site_produto      (CADASTRO do Flow)
 *   fotos                               → product_photos    (R2 da Lurd's) e,
 *                                         enquanto a migração de imagem não
 *                                         roda, o que veio do WC no import
 *   modelagem, elastano, caimento       → fit_product       (camada Lurd's)
 *
 * O site NUNCA consulta WooCommerce nem Giga ao vivo: tudo sai do Postgres
 * local, então a página aguenta ISR/prefetch sem risco pra operação.
 *
 * CURADORIA: só sai no site REF com linha em `site_produto` e `publicado`.
 * Sem isso o site listaria o catálogo inteiro do ERP (milhares de itens de
 * loja física que nunca foram pensados pra venda online).
 */

export interface ListarParams {
  page?: number;
  perPage?: number;
  busca?: string;
  categoria?: string;
  /** Segundo nível da árvore do site: 'manga-curta' dentro de 'blusas'. */
  subcategoria?: string;
  marca?: string;
  cor?: string;
  tamanho?: string;
  precoMin?: number;
  precoMax?: number;
  modelagem?: string;
  /** Atributos da ficha do CRM — os eixos do menu (item 44). */
  tecido?: string;
  ocasiao?: string;
  colecao?: string;
  soPromocao?: boolean;
  soNovidade?: boolean;
  /**
   * Redundante desde 19/08: esgotado já não entra na vitrine (ver
   * `catalogoDaVitrine`). Mantido porque o front antigo ainda manda.
   */
  soDisponivel?: boolean;
  /**
   * USO INTERNO (feed do Meta): traz também as peças esgotadas. O feed
   * precisa do catálogo COMPLETO com `disponivel: false` — peça que SOME do
   * feed vira produto morto pro Meta e recomeça o aprendizado do zero.
   */
  incluirEsgotado?: boolean;
  ordenar?: 'relevancia' | 'novidades' | 'preco-asc' | 'preco-desc' | 'nome';
}

type LinhaErp = {
  ref: string;
  codigo: string;
  cor: string | null;
  tamanho: string | null;
  marca: string | null;
  categoria: string | null;
  descricao: string | null;
  /** Descrição curta do PDV — a campanha por termo lê as duas. */
  descricaoPdv?: string | null;
  preco: number;
  custo: number | null;
  ean: string | null;
  ncm: string | null;
  cst: string | null;
  estoque: number;
  dataAlt: Date | null;
};

@Injectable()
export class LojaCatalogService {
  private readonly logger = new Logger(LojaCatalogService.name);

  /**
   * PISO DE ESTOQUE POR COR (regra do dono, 13/08): variação com menos que
   * isto no total sai do site sozinha — e volta sozinha quando repõe. `1`
   * desliga a regra (só cor zerada some). Env pra ajustar sem deploy.
   */
  private static readonly ESTOQUE_MINIMO_COR = Math.max(
    1,
    Number(process.env.ESTOQUE_MINIMO_COR ?? 10) || 10,
  );

  /** Facetas custam um scan do catálogo — 10 min de cache resolve. */
  private cacheFiltros: { at: number; data: any } | null = null;
  private readonly TTL_FILTROS = 10 * 60_000;

  /**
   * Catálogo montado (todas as peças publicadas). Ver `catalogoPublicado` —
   * o TTL acompanha o `revalidate: 60` da borda do site.
   */
  private cacheCatalogo: { at: number; pecas: any[] } | null = null;
  private catalogoEmVoo: Promise<any[]> | null = null;
  private readonly TTL_CATALOGO = 60_000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly promoCampanha: PromoCampanhaService,
    private readonly eventLoop: EventLoopService,
  ) {}

  private normRef(v?: string | null) {
    return String(v || '').trim().toUpperCase().replace(/\s+/g, '');
  }

  /**
   * Zera os caches de leitura. Quem MUDA o catálogo (edição da retaguarda,
   * classificação em lote, sync) chama isto — senão a vitrine continua
   * servindo a versão anterior por até um minuto e quem cadastrou acha que a
   * ferramenta não salvou.
   */
  invalidarCache() {
    this.cacheCatalogo = null;
    this.cacheFiltros = null;
    this.cacheTaxonomia = null;
    /**
     * A impressão digital cai JUNTO — senão quem chamou "invalide" veria a
     * digital bater com a de antes, a montagem seria pulada e o cache voltaria
     * idêntico. Zerar aqui é o que mantém a promessa desta função: depois dela,
     * a próxima leitura remonta de verdade.
     */
    this.digitalDoCatalogo = '';
    this.montadoEm = 0;
  }

  /** Slug de categoria/subcategoria normalizado — a comparação é sempre por aqui. */
  private slugTaxonomia(v?: string | null) {
    return String(v || '').trim().toLowerCase();
  }

  /**
   * A ORDEM DA VITRINE, em um lugar só. `listar` e o feed da PDP
   * (`descobrir`) precisam ordenar igual: duas cópias divergiriam no primeiro
   * ajuste de relevância. Ordena in-place (o array já é cópia de quem chama).
   */
  private ordenarPecas(pecas: any[], ordenar?: ListarParams['ordenar']) {
    const ord = ordenar || 'relevancia';
    pecas.sort((a, b) => {
      switch (ord) {
        case 'preco-asc': return a.preco - b.preco;
        case 'preco-desc': return b.preco - a.preco;
        case 'nome': return a.nome.localeCompare(b.nome, 'pt-BR');
        case 'novidades': {
          /**
           * "Novidade" é quando a peça ENTROU NO AR (`publicadoEm`), não
           * quando o ERP mexeu nela (13/08) — o critério antigo (`dataAlt`)
           * subia peça velha pro topo a cada acerto de estoque. Desde 27/11 a
           * marcação na mão (`novidadeEm`) conta como entrada também: marcada
           * hoje = chegou hoje = topo (régua em `common/novidade-do-site.ts`;
           * sem isso a peça marcada entraria pelo FIM e a página de 50 a
           * cortaria). Empate ou peça sem carimbo cai pro `atualizadoEm`, só
           * pra ordem ser estável.
           */
          const chaveB = chaveOrdemNovidade(b);
          const chaveA = chaveOrdemNovidade(a);
          if (chaveB !== chaveA) return chaveB - chaveA;
          return new Date(b.atualizadoEm ?? 0).getTime() - new Date(a.atualizadoEm ?? 0).getTime();
        }
        default:
          // Relevância: destaque > lançamento > estoque saudável
          if (a.destaque !== b.destaque) return a.destaque ? -1 : 1;
          if (a.lancamento !== b.lancamento) return a.lancamento ? -1 : 1;
          return b.estoqueTotal - a.estoqueTotal;
      }
    });

    // Esgotado aparece (item 37), mas por último — em QUALQUER ordenação.
    // Sem isto, "menor preço" encheria a primeira tela de peça que não vende.
    pecas.sort((a, b) => Number(b.disponivel) - Number(a.disponivel));
    return pecas;
  }

  /**
   * NOME DE COR AMIGÁVEL (item 46) — o ERP guarda cor de etiqueta.
   *
   * "VD MUSGO ESC" é o que a vendedora bipa; "Verde Musgo Escuro" é o que a
   * cliente lê. A tradução é conservadora de propósito: expande só as
   * abreviações que a casa usa de fato e ajeita a caixa. Palavra desconhecida
   * passa intacta — inventar nome de cor é pior que mostrar a técnica, porque
   * a cliente compara com a foto e perde a confiança na peça.
   *
   * Quando a ficha tiver `tituloComercial` naquela cor, ELE ganha: é escolha
   * humana, e escolha humana sempre vence heurística.
   */
  private static readonly ABREV_COR: Record<string, string> = {
    VD: 'Verde', VM: 'Vermelho', AZ: 'Azul', AM: 'Amarelo', BR: 'Branco',
    PR: 'Preto', RS: 'Rosa', RX: 'Roxo', LR: 'Laranja', MR: 'Marrom',
    CZ: 'Cinza', BG: 'Bege', ESC: 'Escuro', CL: 'Claro', MED: 'Médio',
    ESTP: 'Estampado', EST: 'Estampado', FLR: 'Floral', MESC: 'Mescla',
  };

  /**
   * A GRADE DA CASA — 46 ao 60, de dois em dois (decisão do dono, 06/08).
   *
   * O ERP carrega décadas de rótulo herdado: "42", "44", "G", "GG", "M", "P",
   * "01", "24-29", "G7". Nenhum deles é numeração que a Lurd's vende hoje, e
   * cada um vira uma pílula a mais na barra lateral — filtro que a cliente
   * clica pra achar duas peças de acervo.
   *
   * Numeração DUPLA existe e é legítima ("46/48", "50/52"), mas chega escrita
   * de três jeitos: com barra, com hífen e com espaço. Aqui viram um só.
   */
  // 44 entrou por decisão do dono (07/08): "deixar no filtro 44 46 ... 60".
  private static readonly GRADE_DA_CASA = [44, 46, 48, 50, 52, 54, 56, 58, 60];

  /**
   * OS NÚMEROS QUE UM RÓTULO COBRE, dentro da grade da casa. Fora dela, vazio.
   *
   *   "48"      → [48]
   *   "46/48"   → [46, 48]   (e "46 48", "46-48" — o mesmo escrito de 3 jeitos)
   *   "38", "G" → []          (rótulo herdado, não é o que a loja vende)
   *
   * ⚠️ É a MESMA função pro filtro e pra comparação, de propósito. Se a barra
   * lateral for montada por um critério e o clique casado por outro, o filtro
   * que a cliente acabou de clicar devolve zero peça.
   *
   * O filtro mostra só número SOLTO (decisão do dono, 06/08) — mas a peça
   * marcada "46/48" continua aparecendo tanto no 46 quanto no 48, porque ela
   * veste os dois. Tirar a dupla da lista sem isso faria 38 peças pararem de
   * ser encontradas por tamanho nenhum.
   */
  private numerosDaGrade(bruto?: string | null): number[] {
    const txt = String(bruto || '').trim().toUpperCase();
    if (!txt) return [];
    // Sobrou letra depois de tirar dígito e separador? É "G7", "46A", "GG".
    // A vírgula entra na lista de separadores pra aceitar MULTISSELEÇÃO do
    // filtro ("46,50,58" — cliente marcou três pílulas) sem tratar como texto
    // inválido (bug real, 07/08: filtro de tamanho só aplicava o 1º marcado).
    if (txt.replace(/[\d\s/\-,]/g, '')) return [];
    const numeros = (txt.match(/\d+/g) ?? []).map(Number);
    if (!numeros.length) return [];
    if (!numeros.every((n) => LojaCatalogService.GRADE_DA_CASA.includes(n))) return [];
    return numeros;
  }

  /**
   * O que a vitrine NÃO repete em toda peça (decisão do dono, 06/08).
   *
   * A loja inteira é feminina e plus size: dizer isso em cada título gasta a
   * linha inteira do card com o que não diferencia nada, e empurra pra fora o
   * que a cliente usa pra pedir a peça no WhatsApp — a referência.
   */
  // A limpeza de nome (cor/REF/tamanho/caixa alta) e a classificação pelo
  // nome moram em módulos próprios — ./nome-vitrine.ts e
  // ./classificacao-por-nome.ts — porque o publicar() também usa e porque
  // regra de string sem teste é regressão esperando deploy.

  private corAmigavel(cor: string): string {
    const bruto = String(cor || '').trim();
    if (!bruto) return '';
    return bruto
      .split(/\s+/)
      .map((p) => {
        const chave = p.toUpperCase().replace(/[^A-Z]/g, '');
        const expandida = LojaCatalogService.ABREV_COR[chave];
        if (expandida) return expandida;
        // Título simples: "MARINHO" → "Marinho". Números e códigos passam.
        return /^[A-Za-zÀ-ÿ]+$/.test(p)
          ? p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()
          : p;
      })
      .join(' ');
  }

  /**
   * SQL base das variações publicadas. Junta ERP + estoque somado + curadoria.
   * Estoque: SOMA de todas as lojas (o site vende do consolidado; a reserva
   * por loja entra na fase 2 junto com retirada em loja).
   *
   * 🔴 SÓ FEMININO/PLUS SIZE (corrigido 07/08). O espelho `wincred_produtos`
   * cobre o CATÁLOGO INTEIRO desde que o filtro PLUS_SIZE foi tirado da
   * sincronização (02/07) — inclusive linha masculina e infantil que a rede
   * vende na loja física. Achado do dono: "CALÇA MASCULINA CARGO" apareceu na
   * vitrine do site.
   *
   * Esta é a ÚNICA função que monta variação pro site (`listar`, `filtros`,
   * `porSlug`, `relacionados` — todas passam por aqui), então o filtro entra
   * uma vez só, na fonte, em vez de em cada tela que lê catálogo.
   *
   * A mesma regra de palavra-chave (MASCULIN/INFANTIL na descrição) já existe
   * em três lugares — `product-native.service.ts`, `live-pdv.service.ts`,
   * `product-registration.service.ts` — e nunca tinha chegado aqui, porque
   * o site novo lê o espelho cru direto, não a tabela nativa curada.
   */
  /**
   * FAMÍLIA de uma descrição: a primeira palavra "de produto" que aparece.
   * "CALCA CIGARRETE FEMININA PLUS SIZE 9099 MANIF" → "calca".
   * Mesma heurística do ProductSearchService.familiaOf — se mudar lá, muda aqui.
   */
  private static readonly FAMILIA_IGNORAR = new Set([
    'feminina', 'feminino', 'plus', 'size', 'plussize', 'moda', 'plus-size',
  ]);

  private familiaDe(desc?: string | null): string {
    const palavras = String(desc || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .split(/\s+/)
      .filter(Boolean);
    return (
      palavras.find(
        (w) => w.length >= 4 && !/\d/.test(w) && !LojaCatalogService.FAMILIA_IGNORAR.has(w),
      ) || '_outros'
    );
  }

  /* ── TIPO DE PEÇA: o que a cliente vê no cabide ──────────────────────────
   *
   * 🔴 O ERRO QUE ISTO CONSERTA (Limeira, 13/08/2026): a página "Regata
   * Estampa Mostarda" (REF 132908) tinha DUAS bolinhas — a regata estampada e
   * uma CAMISA LISTRADA AZUL, com outra grade (54, 56, 58, 46/48, 50/52).
   * Dois produtos diferentes vendidos como duas cores da mesma peça. A cliente
   * escolhia a "cor" e recebia outra roupa.
   *
   * A defesa contra REF reciclada existia e não pegou: ela separava pela
   * PRIMEIRA PALAVRA da descrição, e no ERP as duas estão cadastradas como
   * "BLUSA ..." — regata é blusa, camisa é blusa. Primeira palavra igual,
   * produtos diferentes, e a REF reciclada passou direto pela porta.
   *
   * Aqui o que separa é o TIPO: regata ≠ camisa ≠ vestido ≠ calça. Sinônimos
   * caem no mesmo balde de propósito (t-shirt/camiseta/cropped são "blusa"),
   * senão o cadastro irregular racharia peça boa — que é o erro oposto e
   * também custa venda ([[marca-vazia-funde-produtos]]).
   *
   * `familiaDe` fica como estava: é a heurística que o `ProductSearchService`
   * também usa, e divergir ali quebraria o bipe da live. O tipo entra como
   * discriminador ADICIONAL, só do catálogo.
   */
  private static readonly TIPO_POR_PALAVRA: Record<string, string> = {
    regata: 'regata',
    camisa: 'camisa', camisao: 'camisa', chemise: 'camisa',
    vestido: 'vestido', vestidos: 'vestido',
    macacao: 'macacao', macaquinho: 'macacao', jardineira: 'macacao',
    conjunto: 'conjunto',
    saia: 'saia',
    calca: 'calca', calcas: 'calca', pantalona: 'calca', legging: 'calca', leggin: 'calca',
    short: 'short', shorts: 'short', bermuda: 'short',
    jaqueta: 'casaco', casaco: 'casaco', blazer: 'casaco', cardigan: 'casaco',
    colete: 'casaco', kimono: 'casaco', sobretudo: 'casaco',
    body: 'body',
    pijama: 'pijama', robe: 'pijama', camisola: 'pijama',
    blusa: 'blusa', camiseta: 'blusa', tshirt: 'blusa', cropped: 'blusa', bata: 'blusa',
  };

  /**
   * Do mais específico pro mais genérico: "BLUSA REGATA" é REGATA, e "BLUSA
   * MANGA CURTA" é blusa. Sem a ordem, quem chegasse primeiro na frase venceria
   * — e "blusa" chega primeiro justamente nos casos que precisam ser separados.
   */
  private static readonly PRIORIDADE_TIPO = [
    'regata', 'camisa', 'vestido', 'macacao', 'conjunto', 'saia', 'calca',
    'short', 'casaco', 'body', 'pijama', 'blusa',
  ];

  private tipoDePeca(desc?: string | null): string {
    const palavras = new Set(
      String(desc || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        // Hífen e ponto CAEM DENTRO da palavra, não a partem: quebrando em
        // "t" + "shirt", a T-shirt não casava com nada e caía no fallback —
        // o que separava a VOGUE das próprias irmãs.
        .replace(/[^a-z0-9\s]+/g, '')
        .split(/\s+/)
        .filter(Boolean),
    );
    const achados = new Set<string>();
    for (const p of palavras) {
      const t = LojaCatalogService.TIPO_POR_PALAVRA[p];
      if (t) achados.add(t);
    }
    return LojaCatalogService.PRIORIDADE_TIPO.find((t) => achados.has(t)) || '';
  }

  /**
   * A chave que diz "isto é o mesmo produto". Tipo quando dá pra reconhecer;
   * senão a família de sempre, pra descrição fora do vocabulário não virar um
   * balde só ('' agruparia peças que não têm nada a ver).
   */
  private chaveDeProduto(desc?: string | null): string {
    return this.tipoDePeca(desc) || this.familiaDe(desc);
  }

  /**
   * Das linhas de uma REF, devolve SÓ as do produto que a retaguarda publicou.
   * REF com um produto só (o caso normal) passa direto, sem custo.
   */
  private familiaPublicada(ref: string, linhas: LinhaErp[], site: any): LinhaErp[] {
    if (linhas.length < 2) return linhas;

    const porFamilia = new Map<string, LinhaErp[]>();
    for (const l of linhas) {
      const f = this.chaveDeProduto(l.descricao);
      if (!porFamilia.has(f)) porFamilia.set(f, []);
      porFamilia.get(f)!.push(l);
    }
    if (porFamilia.size < 2) return linhas;

    /* 1) O TIPO DO NOME PUBLICADO manda — é a peça que a loja escolheu pôr no
     *    site, e o nome dela veio de quem cadastrou, não do ERP.
     *
     *    Casar por TIPO (e não pela primeira palavra) também conserta um
     *    silêncio antigo: o nome do site é "Regata Estampa Mostarda" e a
     *    descrição do ERP é "BLUSA REGATA FEMININA PLUS SIZE" — primeira
     *    palavra "regata" contra "blusa", nunca casava, e a escolha caía no
     *    desempate por estoque. Ou seja: a peça que ia pro ar era a que tinha
     *    mais peça na arara, não a que a loja publicou.
     */
    const tipoDoSite = this.chaveDeProduto(site?.nome);
    let escolhida = tipoDoSite !== '_outros' ? porFamilia.get(tipoDoSite) : undefined;
    let criterio = 'nome publicado';

    // 2) Sem casar pelo nome: a que tem mais PEÇA EM ESTOQUE — é a que a
    //    cliente realmente consegue comprar. Desempate por nº de variações.
    if (!escolhida) {
      criterio = 'maior estoque';
      let melhorEstoque = -1;
      let melhorLinhas = -1;
      for (const [, ls] of porFamilia) {
        const est = ls.reduce((s, l) => s + (l.estoque || 0), 0);
        if (est > melhorEstoque || (est === melhorEstoque && ls.length > melhorLinhas)) {
          melhorEstoque = est;
          melhorLinhas = ls.length;
          escolhida = ls;
        }
      }
    }

    const descartadas = linhas.length - (escolhida?.length ?? 0);
    /**
     * ACUMULA em vez de logar aqui.
     *
     * O aviso é verdadeiro e útil — cadastro precisa separar essas REFs — mas
     * saía UMA VEZ POR REF RECICLADA, A CADA MONTAGEM DO CATÁLOGO. Medido em
     * 22/08/2026: 114 linhas por montagem, uma montagem por minuto, **4.139
     * linhas em 30 min = 83% de todo o log de produção**. Nesse volume o log
     * deixa de servir pra diagnóstico — o incidente de verdade fica soterrado,
     * e foi exatamente o que atrapalhou achar o congelamento do backend.
     *
     * A informação não se perde: vira um resumo só, emitido no fim da montagem
     * e apenas quando a LISTA MUDA (ver `reportarRecicladas`).
     */
    this.recicladasDaRodada.push({ ref, produtos: porFamilia.size, criterio, descartadas });
    return escolhida ?? linhas;
  }

  /** Preenchido durante a montagem; esvaziado e resumido no fim dela. */
  private recicladasDaRodada: Array<{
    ref: string;
    produtos: number;
    criterio: string;
    descartadas: number;
  }> = [];
  /** Assinatura da última lista reportada — só fala de novo se mudar. */
  private assinaturaRecicladas = '';

  /**
   * UM resumo por montagem, e só quando a lista de REFs recicladas muda.
   *
   * Trocar 114 linhas/minuto por 1 linha quando alguém mexe no cadastro
   * mantém o sinal (dá pra ver que existem REFs pra separar, e quais) e mata o
   * ruído. O total continua visível a qualquer momento em
   * `GET /api/loja-catalog/recicladas` — quem vai CONSERTAR precisa da lista
   * inteira, não de um pedaço no log.
   */
  private reportarRecicladas() {
    const achadas = this.recicladasDaRodada;
    this.recicladasDaRodada = [];
    this.ultimasRecicladas = achadas;

    const assinatura = achadas.map((r) => r.ref).sort().join(',');
    if (assinatura === this.assinaturaRecicladas) return; // nada mudou: silêncio
    this.assinaturaRecicladas = assinatura;

    if (!achadas.length) {
      this.logger.log('[catalogo] nenhuma REF reciclada — todas as REFs publicadas têm um produto só');
      return;
    }
    const amostra = achadas.slice(0, 10).map((r) => r.ref).join(', ');
    const resto = achadas.length > 10 ? ` (+${achadas.length - 10})` : '';
    this.logger.warn(
      `[catalogo] ${achadas.length} REF(s) recicladas — mais de um produto na mesma REF no ERP. ` +
        `Escolhi um por REF e ignorei ${achadas.reduce((s, r) => s + r.descartadas, 0)} variação(ões). ` +
        `REFs: ${amostra}${resto}. Lista completa em GET /api/loja-catalog/recicladas.`,
    );
  }

  /** Última lista completa, pra quem for consertar o cadastro. */
  private ultimasRecicladas: Array<{
    ref: string;
    produtos: number;
    criterio: string;
    descartadas: number;
  }> = [];

  recicladas() {
    return {
      total: this.ultimasRecicladas.length,
      variacoesIgnoradas: this.ultimasRecicladas.reduce((s, r) => s + r.descartadas, 0),
      refs: this.ultimasRecicladas,
    };
  }

  // ── VARIAÇÃO DUPLICADA E FICHA SEM MARCA — mesmos moldes das recicladas ──
  // Eram os dois últimos avisos POR REF da montagem: ~250 linhas a cada 10min
  // estouravam o teto de 500 logs/s do Railway e derrubavam log de incidente.

  private duplicadasDaRodada: Array<{
    ref: string;
    variacoes: Array<{ cor: string | null; tamanho: string | null; codigos: string[] }>;
  }> = [];
  private assinaturaDuplicadas = '';
  private ultimasDuplicadas: typeof this.duplicadasDaRodada = [];

  private fichasSemMarcaDaRodada: Array<{
    ref: string;
    fichas: number;
    marcaDaPeca: string;
    marcaUsada: string;
  }> = [];
  private assinaturaFichasSemMarca = '';
  private ultimasFichasSemMarca: typeof this.fichasSemMarcaDaRodada = [];

  private reportarDuplicadas() {
    const achadas = this.duplicadasDaRodada;
    this.duplicadasDaRodada = [];
    this.ultimasDuplicadas = achadas;

    const assinatura = achadas.map((d) => d.ref).sort().join(',');
    if (assinatura === this.assinaturaDuplicadas) return; // nada mudou: silêncio
    this.assinaturaDuplicadas = assinatura;
    if (!achadas.length) return;

    const variacoes = achadas.reduce((s, d) => s + d.variacoes.length, 0);
    const amostra = achadas.slice(0, 10).map((d) => d.ref).join(', ');
    const resto = achadas.length > 10 ? ` (+${achadas.length - 10})` : '';
    this.logger.warn(
      `[catalogo] ${achadas.length} REF(s) com variação cor+tamanho duplicada (${variacoes} variação(ões)) — ` +
        `vale a de maior estoque. REFs: ${amostra}${resto}. Lista completa em GET /api/loja-catalog/duplicadas.`,
    );
  }

  private reportarFichasSemMarca() {
    const achadas = this.fichasSemMarcaDaRodada;
    this.fichasSemMarcaDaRodada = [];
    this.ultimasFichasSemMarca = achadas;

    const assinatura = achadas.map((f) => f.ref).sort().join(',');
    if (assinatura === this.assinaturaFichasSemMarca) return;
    this.assinaturaFichasSemMarca = assinatura;
    if (!achadas.length) return;

    const amostra = achadas.slice(0, 10).map((f) => f.ref).join(', ');
    const resto = achadas.length > 10 ? ` (+${achadas.length - 10})` : '';
    this.logger.warn(
      `[catalogo] ${achadas.length} REF(s) com mais de uma ficha e marca que não casa — ` +
        `usada a mais preenchida. Cadastro precisa de limpeza. REFs: ${amostra}${resto}. ` +
        `Lista completa em GET /api/loja-catalog/duplicadas.`,
    );
  }

  /** Variações duplicadas + fichas sem marca da última montagem, pro conserto. */
  duplicadas() {
    return {
      variacoesDuplicadas: {
        total: this.ultimasDuplicadas.length,
        refs: this.ultimasDuplicadas,
      },
      fichasSemMarca: {
        total: this.ultimasFichasSemMarca.length,
        refs: this.ultimasFichasSemMarca,
      },
    };
  }

  /**
   * A REF-BASE em SQL — a MESMA regra de `common/ref-base.ts`, no banco.
   *
   * `refBaseOf` corta tudo depois do último dígito e devolve a REF inteira
   * quando não sobra nada ("GRAVATA"). O `NULLIF/COALESCE` é justamente esse
   * "senão a própria REF": sem ele, toda REF sem dígito viraria string vazia e
   * cairia no mesmo balde.
   *
   * Existe pra buscar a FAMÍLIA numa consulta só. Se a regra do TypeScript
   * mudar, esta muda junto — duas versões da mesma regra é o erro que criou
   * este arquivo.
   */
  private static readonly SQL_REF_BASE = `COALESCE(NULLIF(regexp_replace(UPPER(TRIM(p.ref)), '[^0-9]+$', ''), ''), UPPER(TRIM(p.ref)))`;

  private readonly SQL_VARIACOES = `
    SELECT
      UPPER(TRIM(p.ref))                          AS ref,
      p.codigo                                    AS codigo,
      NULLIF(TRIM(p.cor), '')                     AS cor,
      NULLIF(TRIM(p.tamanho), '')                 AS tamanho,
      NULLIF(TRIM(p.marca), '')                     AS marca,
      NULLIF(TRIM(p."nomeGrupo"), '')              AS categoria,
      NULLIF(TRIM(p."descricaoCompleta"), '')      AS descricao,
      NULLIF(TRIM(p."descricaoPdv"), '')           AS "descricaoPdv",
      COALESCE(p."vendaUn", 0)::float8             AS preco,
      p.custo::float8                             AS custo,
      NULLIF(TRIM(p.ean), '')                     AS ean,
      NULLIF(TRIM(p.ncm), '')                     AS ncm,
      NULLIF(TRIM(p.cst), '')                     AS cst,
      ${sqlDisponivel('e.total', 'r.qtd')}        AS estoque,
      p."dataAlt"                                 AS "dataAlt"
    FROM wincred_produtos p
    LEFT JOIN (
      -- SEM A LOJA-CANAL (dono, 24/08): o saldo dela não é peça na arara, e o
      -- site não pode prometer o que ninguém tem. Ver common/loja-canal.ts —
      -- eram 5 SKUs cujo único estoque positivo da rede estava lá. Sem a
      -- DEPOSITO também (dono, 19/10): ela não separa pedido, então o site não
      -- promete o que só ela tem (common/loja-sem-separacao.ts).
      SELECT codigo, SUM(COALESCE(estoque, 0)) AS total
        FROM wincred_estoque ${SQL_SO_QUEM_SEPARA} GROUP BY codigo
    ) e ON e.codigo = p.codigo
    -- ── MENOS O QUE JÁ ESTÁ PROMETIDO A OUTRA CLIENTE (31/08) ──
    -- A vitrine passa a contar o MESMO número que o guarda do carrinho cobra
    -- (common/estoque-reservado.ts). Enquanto eram duas contas, a peça aparecia
    -- disponível na grade e o pedido era recusado no clique de pagar: 151
    -- recusas por "esgotou" em 41 sessões numa semana, 108 delas na BMM-100 —
    -- que tinha 582 peças na rede. O que esgotara era a cor+tamanho dela.
    -- Custo medido da junção: 0,9 ms (índice de status + índice de order_id).
    LEFT JOIN (${sqlReservadoPorSku()}) r ON r.sku = p.codigo
    WHERE p.ref IS NOT NULL AND TRIM(p.ref) <> ''
      AND UPPER(COALESCE(p."descricaoCompleta", '')) NOT LIKE '%MASCULIN%'
      AND UPPER(COALESCE(p."descricaoCompleta", '')) NOT LIKE '%INFANTIL%'
      AND UPPER(COALESCE(p."nomeGrupo", '')) NOT LIKE '%MASCULIN%'
      AND UPPER(COALESCE(p."nomeGrupo", '')) NOT LIKE '%INFANTIL%'
  `;

  /**
   * DUAS LINHAS DE FICHA DA MESMA COR VIRAM UMA (ver o bloco do `fichaPorCor`).
   *
   * `base` é quem chegou primeiro — a ficha escolhida — e manda no conteúdo;
   * `extra` só preenche o que estiver vazio, porque a retaguarda pode ter
   * digitado o título numa ficha e a bolinha na outra sem saber que eram duas.
   * O STATUS é a exceção: "fora do site" de qualquer uma vence, sempre.
   */
  private fundirFichaCor(base: any, extra: any) {
    const escondida =
      base?.statusPublicacao === 'nao_publicar' || extra?.statusPublicacao === 'nao_publicar';
    // A bolinha vem em BLOCO: tipo, hex e foco são a mesma decisão. Misturar o
    // hex de uma com o recorte da outra pinta uma cor que ninguém escolheu.
    const temBolinha = (c: any) => Boolean(c?.corHex) || c?.swatchTipo === 'foto';
    const bolinha = temBolinha(base) || !temBolinha(extra) ? base : extra;
    return {
      ...base,
      statusPublicacao: escondida ? 'nao_publicar' : base?.statusPublicacao,
      tituloComercial: base?.tituloComercial || extra?.tituloComercial || null,
      youtubeUrl: base?.youtubeUrl || extra?.youtubeUrl || null,
      swatchTipo: bolinha?.swatchTipo,
      corHex: bolinha?.corHex ?? null,
      swatchFocoX: bolinha?.swatchFocoX ?? null,
      swatchFocoY: bolinha?.swatchFocoY ?? null,
    };
  }

  /**
   * Peça montada a partir das variações de uma REF.
   *
   * A PÁGINA DO SITE É UMA SÓ POR REF (decisão do dono, 03/08): a cliente
   * escolhe a COR numa bolinha e só depois o tamanho. Por isso `cores` não é
   * mais uma lista de nomes — cada cor carrega o que muda ao ser escolhida:
   * fotos, grade de tamanhos com estoque, preço e a bolinha.
   */
  private montarPeca(
    ref: string, linhas: LinhaErp[], site: any, fit: any, fotos: any[] = [], ficha?: any,
    /** Peças da família já vendidas (loja + site + histórico do ERP antigo). */
    vendas = 0,
    /**
     * TODAS as fichas da família — não só a escolhida. O "não publicar" de uma
     * cor pode ter sido gravado na ficha da REF irmã (é lá que a cor mora), e
     * olhar só a ficha escolhida faria a decisão da retaguarda não valer nada.
     */
    fichasTodas: any[] = [],
    /**
     * A campanha por termo (`PromoCampanhaService.regra()`), a MESMA que a
     * trava do carrinho e o caixa usam. Decide LINHA a LINHA. null = sem
     * campanha (a peça monta com o preço da loja).
     */
    regraCampanha: RegraCampanha | null = null,
    /**
     * Preço ANTERIOR por código (`precoAnteriorPorCodigo`) — o histórico de
     * onde nasce o "de/por" automático. null = caminho sem o mapa: a peça
     * monta normal, só sem âncora.
     */
    precoAnterior: Map<string, number> | null = null,
    /**
     * Preço "DE" REGISTRADO (`product.precoDe`, dono 26/08) — âncora
     * declarada pela retaguarda; vence o histórico quando existe.
     */
    precoDeRegistrado: Map<string, number> | null = null,
  ) {
    /* ── FOTO DO WORDPRESS APAGADO SAI ANTES DE TUDO (14/09/2026) ──────────
     *
     * A galeria do R2 entra aqui como `fotos` (linhas de `product_photos`) e
     * governa MUITO mais que a capa: é ela que decide quais cores são
     * visíveis, qual cor abre a PDP e se a peça chega à vitrine. Por isso o
     * corte é na ENTRADA — se a foto morta sobrevivesse até a montagem da
     * galeria, ela continuaria mandando na bolinha e no card.
     *
     * Hoje `product_photos` não tem nenhuma linha de `/wp-content/` (medido:
     * 5.657 fotos, todas no R2). Isto é guarda, não conserto: o que estava
     * furado era o FALLBACK do acervo do WC, logo abaixo. Ver
     * `common/foto-viva.ts` pro incidente inteiro.
     *
     * O acervo do WC (`site_produto.imagens`) é filtrado no mesmo movimento,
     * e as duas contagens somam `fotosMortasDescartadas` — é esse número que
     * impede "peça sem foto" de virar vazio calado na hora do relatório.
     */
    const fotosDoR2 = fotosVivas(fotos, (f: any) => f?.url ?? f?.src);
    const acervoWc = fotosVivas((site?.imagens as any[]) ?? [], (i: any) => i?.src);
    const fotosMortasDescartadas =
      fotos.length - fotosDoR2.length +
      (((site?.imagens as any[]) ?? []).length - acervoWc.length);
    fotos = fotosDoR2;

    /* ── ⚠️ UMA REF PODE SER TRÊS PRODUTOS (bug de preço, 07/08) ───────────
     *
     * O Giga RECICLA referência. A REF 9099, por exemplo, é ao mesmo tempo:
     *   BOLERO MANGA LONGA (tam 10–16, R$ 59,90)
     *   CALCA CIGARRETE PLUS SIZE (tam 46–60, R$ 339,90)
     *   VESTIDO MANGA CURTA (tam 46–56, R$ 129,90)
     *
     * Juntando tudo numa peça só, o site anunciou a CALÇA DE R$ 339,90 POR
     * R$ 59,90 — o `Math.min` dos preços pegou o do bolero — com grade "do 14
     * ao 60". Preço errado no ar é prejuízo em cada venda, não estética.
     *
     * Aqui a REF é separada por FAMÍLIA (a primeira palavra significativa da
     * descrição — a mesma regra que a live usa pra não bipar peça errada) e a
     * peça é montada com UMA família só. Qual: a que casa com o nome que a
     * retaguarda publicou; sem casar, a que tem mais peça em estoque.
     */
    linhas = this.familiaPublicada(ref, linhas, site);

    /* ── DEDUPE: a mesma cor+tamanho não pode aparecer duas vezes ──────────
     * O catálogo tem REF cadastrada mais de uma vez (códigos diferentes pra
     * MESMO cor+tamanho). Sem tratar, a cliente via "44 46 46 48 48 50 50".
     *
     * Regra do dono (03/08): NUNCA duplicar; entre os cadastros duplicados
     * fica o de MAIOR QUANTIDADE — e a duplicidade é REPORTADA. Somar os dois
     * seria pior: inflaria o estoque de um erro de cadastro e o site venderia
     * peça que não existe.
     */
    const chaveVar = (l: LinhaErp) =>
      `${(l.cor || '').trim().toUpperCase()}|${(l.tamanho || '').trim().toUpperCase()}`;

    const melhorPorVariacao = new Map<string, LinhaErp>();
    const duplicadas: Array<{ cor: string | null; tamanho: string | null; codigos: string[] }> = [];
    for (const l of linhas) {
      const k = chaveVar(l);
      const atual = melhorPorVariacao.get(k);
      if (!atual) {
        melhorPorVariacao.set(k, l);
        continue;
      }
      // Empate de estoque: fica o de código menor, só pra ser determinístico
      // (duas respostas diferentes pra mesma peça confundem mais que o erro).
      const vence =
        (l.estoque || 0) > (atual.estoque || 0) ||
        ((l.estoque || 0) === (atual.estoque || 0) && String(l.codigo) < String(atual.codigo));
      if (vence) melhorPorVariacao.set(k, l);

      const registro = duplicadas.find(
        (d) => (d.cor || '') === (l.cor || '') && (d.tamanho || '') === (l.tamanho || ''),
      );
      if (registro) {
        if (!registro.codigos.includes(l.codigo)) registro.codigos.push(l.codigo);
      } else {
        duplicadas.push({ cor: l.cor, tamanho: l.tamanho, codigos: [atual.codigo, l.codigo] });
      }
    }
    if (duplicadas.length) {
      // Era um WARN por REF — ~250 linhas POR MONTAGEM (a cada 10min), o que
      // estourava o teto de 500 logs/s do Railway e DERRUBAVA log de verdade
      // (1.055 mensagens descartadas no boot de 01/09). Vira acumulador; o
      // resumo sai em reportarDuplicadas(), e a lista completa no endpoint.
      this.duplicadasDaRodada.push({ ref, variacoes: duplicadas });
    }
    let unicas = Array.from(melhorPorVariacao.values());

    /**
     * O SITE VENDE 44 AO 60 (dono 07/08). Tamanho fora da grade da casa é
     * acervo de loja física ("38", "G", "01", "24-29") e não pode aparecer na
     * vitrine — nem na grade, nem puxando o preço "a partir de" pra baixo.
     *
     * Guarda: se a peça INTEIRA estiver fora da grade (peça de letra, por
     * exemplo), mantém como está. Melhor uma grade herdada visível do que uma
     * peça publicada sem tamanho nenhum pra escolher.
     */
    const daGrade = unicas.filter((l) => this.numerosDaGrade(l.tamanho).length > 0);
    if (daGrade.length) unicas = daGrade;

    /**
     * O 44 CUSTA O MESMO QUE O 46 (dono 07/08).
     *
     * Em várias peças o fornecedor cobra menos pelo 44, e esse preço menor
     * virava o "a partir de" do card — a cliente de 52 via um valor que não
     * existe pra ela e descobria a diferença só no carrinho. Na Lurd's o 44 é
     * vendido pelo preço do 46.
     */
    const precoDo46 = unicas.find((l) => this.numerosDaGrade(l.tamanho).includes(46) && l.preco > 0)?.preco;
    if (precoDo46) {
      unicas = unicas.map((l) =>
        this.numerosDaGrade(l.tamanho).includes(44) && l.preco !== precoDo46
          ? { ...l, preco: precoDo46 }
          : l,
      );
    }

    /* ── COR SEM FOTO NÃO EXISTE PRO SITE — E NEM SEU ESTOQUE ──────────────
     *
     * Regra do dono, reafirmada em 13/08: **não libere cor sem foto**. Por 6
     * horas o site mostrou cor sem foto usando a foto das irmãs; a medição
     * mostrou o tamanho disso — 320 cores, 8.925 peças — e uma bolinha
     * mostrando a peça errada custa mais que a venda que ela traria.
     *
     * O QUE MUDA DE VERDADE AQUI: o corte passou pra ANTES da conta.
     *
     * Antes, a cor sumia da bolinha mas o estoque dela CONTINUAVA somando no
     * total e na grade da peça. Deu no que deu na REF VOGUE: o site anunciava
     * 570 peças e "91 no 46", e só tinha bolinha pra 178 — 392 peças
     * anunciadas que a cliente não tinha como comprar. Prometer o que não se
     * vende é pior que a cor a menos.
     *
     * Agora a peça inteira (preço, faixas, grade, estoque total e bolinhas)
     * nasce das MESMAS linhas: as das cores que têm foto. O que não aparece
     * não conta.
     *
     * Cor sem foto continua invisível mesmo com peça na arara — a saída é
     * subir a foto na tela master, e aí ela volta sozinha.
     */
    const fotosPorCor = new Map<string, any[]>();
    for (const f of fotos) {
      const k = String(f.cor || '').toUpperCase();
      if (!fotosPorCor.has(k)) fotosPorCor.set(k, []);
      fotosPorCor.get(k)!.push(f);
    }
    /**
     * Duas guardas, e as duas já salvaram tela:
     *
     * - `fotos.length === 0`: peça sem foto NENHUMA (acervo antigo, sem cor
     *   associada) mostra todas as cores, como sempre mostrou.
     * - linha SEM cor entra sempre: peça de cor única não tem o que casar, e
     *   filtrar por cor a apagaria inteira.
     */
    const semFotoNaPeca = fotos.length === 0;
    const visivel = (l: LinhaErp) =>
      !l.cor || semFotoNaPeca || fotosPorCor.has(String(l.cor).trim().toUpperCase());
    const comFoto = unicas.filter(visivel);
    /**
     * Se NENHUMA linha sobrou, as fotos existem mas nenhuma está associada a
     * cor (import antigo). Rachar a peça aqui a deixaria sem preço, sem grade
     * e sem estoque — pior que a bolinha errada. Fica como estava.
     */
    if (comFoto.length) unicas = comFoto;

    // Preço CHEIO (o "de" riscado), antes de qualquer promoção. Sai das
    // ÚNICAS: somar cadastro duplicado inflaria o estoque do site e faria
    // vender peça que não existe na arara.
    const precoCheio = (() => {
      const ps = unicas.map((l) => l.preco).filter((p) => p > 0);
      return ps.length ? Math.min(...ps) : 0;
    })();

    /**
     * O SITE SEGUE O PREÇO DA LOJA — SEMPRE (ordem do dono, 26/08).
     *
     * O `precoPromo` digitado só no site MORREU neste dia: CHIC e SMILE
     * estavam a R$ 59,90 no site com o caixa das 14 lojas cobrando R$ 79,90 —
     * exatamente a divergência que a ordem proíbe. A loja tem UM preço
     * (`vendaUn`), e é ele que o site vende, com a única promoção
     * compartilhada (a campanha do caixa, logo abaixo). Promoção de site agora
     * se faz baixando o preço DA LOJA (editor de produtos, "Preço em bloco") —
     * o espelho reflete na hora e o "de/por" nasce sozinho do histórico. As
     * colunas `precoPromo`/`precoDe` ficam no banco como registro do que já
     * foi digitado; nenhum caminho as lê mais (nem a trava do carrinho, nem a
     * troca de peça — divergir entre eles recusaria pedido no checkout).
     */

    /**
     * CAMPANHA DO CAIXA VALENDO NO SITE — hoje "Inverno 30%" por termo
     * (15/09/2026; até ali eram os 50% do "liquida antigos", desde 15/08).
     *
     * O desconto é aplicado LINHA A LINHA, antes de qualquer conta: preço da
     * peça, faixas por tamanho, preço de cada cor, preço de cada tamanho e as
     * variações que o carrinho lê nascem todos já descontados. Descontar só no
     * total deixaria a bolinha da cor e a grade da PDP mostrando preço cheio —
     * a cliente escolhe a cor e o número "sobe".
     *
     * E a DECISÃO também é por linha, pelo texto de cada código: a REF que o
     * Giga reciclou (bolero + calça + vestido sob o mesmo número) não passa o
     * desconto do casaco pra peça do lado.
     *
     * Quem decide é a régua da campanha, a MESMA que a trava do carrinho
     * consulta na hora de cobrar. Divergir aqui não faz a cliente pagar mais:
     * faz o pedido ser RECUSADO no checkout ("o preço foi atualizado").
     */
    const cheioPorCodigo = new Map(unicas.map((l) => [l.codigo, l.preco]));
    const naCampanha = new Set<string>();
    let motivoCampanha: string | null = null;
    if (regraCampanha && precoCheio > 0) {
      for (const l of unicas) {
        if (!(l.preco > 0)) continue;
        const d = regraCampanha.decidir({
          ref: l.ref, codigo: l.codigo, descricao: l.descricao,
          descricaoPdv: l.descricaoPdv ?? null, grupo: l.categoria,
          dataCadastro: l.dataAlt ?? null,
        });
        if (!d.entra) continue;
        naCampanha.add(l.codigo);
        motivoCampanha = motivoCampanha ?? d.motivo;
      }
      if (naCampanha.size) {
        unicas = unicas.map((l) =>
          naCampanha.has(l.codigo) ? { ...l, preco: regraCampanha.precoComDesconto(l.preco) } : l,
        );
      }
    }

    const precos = unicas.map((l) => l.preco).filter((p) => p > 0);
    const preco = precos.length ? Math.min(...precos) : 0;
    /**
     * A âncora da campanha é o preço CHEIO da linha que dá o "a partir de".
     * Família inteira na campanha (o normal) → é o `precoCheio` de sempre.
     * Família de REF reciclada com só parte dentro → o riscado é o da peça
     * que está com desconto, nunca o preço de outra peça da mesma REF.
     */
    const linhaDoPreco = unicas.find((l) => l.preco === preco && naCampanha.has(l.codigo));
    const ancoraCampanha = linhaDoPreco ? (cheioPorCodigo.get(linhaDoPreco.codigo) ?? null) : null;

    /**
     * "DE/POR" AUTOMÁTICO — o preço original é o que a PRÓPRIA LOJA cobrava.
     *
     * Toda mudança de preço passa pelo editor e fica auditada em
     * `product_edit_audit` (ANTES→DEPOIS). O "de" riscado sai dali: o último
     * preço MAIOR praticado dentro da janela (`SITE_PRECO_DE_DIAS`, 90 dias) —
     * âncora real, do nosso próprio caixa, não número de criativo. Aumento de
     * preço não vira "de" (anterior menor que o atual é descartado), e a peça
     * da campanha mantém o preço cheio como âncora (é o que o caixa riscaria).
     */
    const maiorNoMapa = (mapa: Map<string, number> | null): number | null => {
      if (!mapa?.size || !(preco > 0)) return null;
      let maior = 0;
      for (const l of unicas) {
        const cod = String(l.codigo ?? '').trim().replace(/^0+/, '');
        const ant = (cod && mapa.get(cod)) || 0;
        if (ant > maior) maior = ant;
      }
      return maior > preco ? Math.round(maior * 100) / 100 : null;
    };
    /**
     * Precedência da âncora: campanha do caixa (preço cheio) → DE REGISTRADO
     * pela retaguarda (`product.precoDe`, 26/08) → histórico automático de queda.
     */
    const anchorRegistrado = ancoraCampanha ? null : maiorNoMapa(precoDeRegistrado);
    const anchorHistorico = ancoraCampanha || anchorRegistrado ? null : maiorNoMapa(precoAnterior);
    const precoDe = ancoraCampanha ?? (anchorRegistrado ?? anchorHistorico);

    /**
     * NOVIDADES — régua única em `common/novidade-do-site.ts` (27/11/2026):
     * entra por IDADE (`publicadoEm`, como desde 13/08) OU pela marcação NA
     * MÃO da retaguarda (`novidadeEm`, "chegou hoje" mesmo com cadastro
     * antigo); as duas saem sozinhas depois de `NOVIDADE_DIAS`.
     */
    const novidade = decidirNovidade({ publicadoEm: site?.publicadoEm, novidadeEm: site?.novidadeEm });
    const estoqueTotal = unicas.reduce((s, l) => s + (l.estoque || 0), 0);

    /**
     * QUEBRA DE PREÇO POR FAIXA (dono 07/08): "do 44 ao 54 mesmo preço, às
     * vezes do 56 ao 60 muda — precisamos mostrar os 2 preços".
     *
     * Mostrar só o menor faz a cliente do 58 descobrir o preço real no
     * carrinho, que é onde ela desiste. Aqui sai a lista de faixas contíguas
     * de tamanho por preço; o site mostra "R$ 199,90 (44–54) · R$ 219,90
     * (56–60)" quando há mais de uma.
     */
    const faixasPreco = (() => {
      const porNumero = new Map<number, number>();
      for (const l of unicas) {
        if (!(l.preco > 0)) continue;
        for (const n of this.numerosDaGrade(l.tamanho)) {
          // Mesma numeração em preços diferentes (cor cara e cor barata): o
          // menor manda, senão a faixa promete o que a cliente não acha.
          const atual = porNumero.get(n);
          if (atual == null || l.preco < atual) porNumero.set(n, l.preco);
        }
      }
      const numeros = Array.from(porNumero.keys()).sort((a, b) => a - b);
      const faixas: Array<{ de: number; ate: number; preco: number }> = [];
      for (const n of numeros) {
        const p = porNumero.get(n)!;
        const ultima = faixas[faixas.length - 1];
        if (ultima && ultima.preco === p) ultima.ate = n;
        else faixas.push({ de: n, ate: n, preco: p });
      }
      // Uma faixa só = preço único: o card já mostra isso, não precisa repetir.
      return faixas.length > 1 ? faixas : [];
    })();

    // Grade: tamanho na ordem da numeração plus, com estoque somado por tamanho
    const porTamanho = new Map<string, number>();
    const cores = new Map<string, { nome: string; estoque: number }>();
    for (const l of unicas) {
      if (l.tamanho) porTamanho.set(l.tamanho, (porTamanho.get(l.tamanho) || 0) + (l.estoque || 0));
      if (l.cor) {
        const c = cores.get(l.cor) || { nome: l.cor, estoque: 0 };
        c.estoque += l.estoque || 0;
        cores.set(l.cor, c);
      }
    }
    const ordemTam = (t: string) => {
      // Híbrido ordena pelo PRIMEIRO número: "46/48" fica em 46, antes do 50.
      // (Colar todos os dígitos virava 4648 e mandava o híbrido pro fim.)
      const m = String(t).match(/\d+/);
      return m ? parseInt(m[0], 10) : 999;
    };
    const tamanhos = Array.from(porTamanho.entries())
      .sort((a, b) => ordemTam(a[0]) - ordemTam(b[0]))
      .map(([label, est]) => ({ label, estoque: est, disponivel: est > 0 }));

    /* ── CORES como VARIAÇÃO ESCOLHÍVEL ─────────────────────────────────
     * Cada cor devolve tudo que muda quando a cliente clica na bolinha:
     * suas fotos, sua grade (só os tamanhos daquela cor) e seu preço.
     *
     * Três coisas decidem se a cor aparece, e as três são independentes:
     * FOTO (aplicada lá em cima, nas linhas), ESTOQUE (no filtro adiante) e o
     * "não publicar" da ficha. A foto voltou a ser critério em 13/08, algumas
     * horas depois de ter sido solta — ver o bloco "COR SEM FOTO NÃO EXISTE
     * PRO SITE". A ficha (`produto_ficha_cor`) traz a bolinha — hex do
     * conta-gotas ou recorte da foto pra estampa.
     */
    /**
     * A ficha ESCOLHIDA entra primeiro e manda no conteúdo; as das irmãs
     * completam as cores — e os campos — que só existem nelas.
     *
     * ⚠️ MAS "FORA DO SITE" É VETO, NÃO EMPATE (19/08/2026). A MESMA COR pode
     * ter DUAS linhas de ficha quando a REF tem DUAS fichas — o caso de toda
     * peça SEM MARCA no ERP: o importador de fotos grava a ficha com marca
     * VAZIA (`wc-fotos-import`) e a tela master grava com "SEM MARCA"
     * (`produto-master`: `row.marca || 'SEM MARCA'`). Eram 62 REFs assim na
     * produção. Com o primeiro-ganha puro, esconder a cor na tela virava um
     * `nao_publicar` gravado numa linha que a vitrine não lia: a
     * **350842/CHOCOLATE foi marcada "fora do site" em 18/08 e seguiu à
     * venda** — sem nem aparecer em `coresOcultas`, então nem a tela de cores
     * denunciava. Esconder é decisão humana explícita; publicar é o default.
     * Por isso o "não publicar" de QUALQUER ficha da família vale.
     */
    const fichaPorCor = new Map<string, any>();
    for (const fx of [ficha, ...fichasTodas]) {
      for (const c of ((fx?.cores ?? []) as any[])) {
        const k = String(c.cor || '').toUpperCase();
        const atual = fichaPorCor.get(k);
        fichaPorCor.set(k, atual ? this.fundirFichaCor(atual, c) : { ...c });
      }
    }
    // `fotosPorCor` já foi montado LÁ EM CIMA, antes das contas — é ele que
    // decide quais linhas entram na peça (ver "COR SEM FOTO NÃO EXISTE PRO
    // SITE"). Montar de novo aqui não quebraria nada, mas esconderia que o
    // corte acontece antes do preço e da grade, que é o ponto todo.

    const coresDetalhadas = Array.from(cores.keys())
      .sort((a, b) => a.localeCompare(b, 'pt-BR'))
      .map((nomeCor) => {
        const chave = nomeCor.toUpperCase();
        const daCor = unicas.filter((l) => (l.cor || '').toUpperCase() === chave);
        const suasFotos = fotosPorCor.get(chave) ?? [];
        const f = fichaPorCor.get(chave);
        const precosCor = daCor.map((l) => l.preco).filter((p) => p > 0);
        const capa = suasFotos[0]?.url ?? null;

        return {
          nome: nomeCor,
          /** REF e marca DONAS da cor (numa família pode ser a irmã) — é onde
           *  a tela de cores grava o "não publicar" da ficha. */
          refDona: (daCor[0] as any)?.ref || ref,
          marcaDona: (daCor[0] as any)?.marca ?? null,
          /** O que a cliente lê. Título da ficha ganha da tradução automática. */
          nomeAmigavel: String(f?.tituloComercial || '').trim() || this.corAmigavel(nomeCor),
          estoque: daCor.reduce((s, l) => s + (l.estoque || 0), 0),
          preco: precosCor.length ? Math.min(...precosCor) : 0,
          // Bolinha: 'cor' = hex tirado da foto; 'foto' = recorte da estampa,
          // enquadrado pelo ponto que a retaguarda clicou.
          swatch: {
            tipo: f?.swatchTipo === 'foto' ? 'foto' : 'cor',
            hex: f?.corHex ?? null,
            focoX: f?.swatchFocoX ?? null,
            focoY: f?.swatchFocoY ?? null,
            imagem: capa,
          },
          fotos: suasFotos.map((x: any) => ({
            src: x.url,
            alt: `${site?.nome || ref} ${nomeCor}`,
          })),
          titulo: f?.tituloComercial ?? null,
          youtubeUrl: f?.youtubeUrl ?? null,
          tamanhos: daCor
            .filter((l) => l.tamanho)
            .sort((a, b) => ordemTam(a.tamanho!) - ordemTam(b.tamanho!))
            .map((l) => ({
              label: l.tamanho!,
              sku: l.codigo,
              ean: l.ean,
              preco: l.preco,
              estoque: l.estoque || 0,
              disponivel: (l.estoque || 0) > 0,
            })),
        };
      })
      /* ── QUEM VIRA BOLINHA: TEM FOTO **E** TEM PEÇA ────────────────────
       *
       * As duas condições vieram de decisões do dono no mesmo dia (13/08), e
       * cada uma conserta um erro oposto que convivia na MESMA peça:
       *
       *   FOTO  — "não libere cor sem foto". Sem ela, 320 cores da rede
       *           entravam mostrando a foto de uma cor irmã. Bolinha que
       *           mostra a peça errada custa mais que a venda que traz.
       *   PEÇA  — "quando zerar, tirar do site — caso da VINHO". Ela estava
       *           zerada nos 8 tamanhos e seguia na tela por ter foto bonita:
       *           bolinha que só leva a "esgotado" gasta o clique da cliente.
       *
       * O filtro de FOTO já foi aplicado lá em cima, nas linhas — de propósito.
       * Cortar só aqui deixava o estoque da cor invisível somando no total e na
       * grade da peça, e foi assim que a VOGUE anunciou 570 peças tendo bolinha
       * pra 178. Aqui sobra a condição de ESTOQUE, que não distorce conta
       * nenhuma: cor zerada soma zero.
       *
       * Peça inteira zerada = nenhuma cor, e aí a PDP cai no caminho de
       * esgotado que já existe ("pode ter na loja, chame uma consultora").
       */
      .filter((c) => c.estoque > 0);

    /**
     * DOIS FILTROS por cor, além do estoque zero acima:
     *
     * 1. "NÃO PUBLICAR" da ficha (13/08): o botão MANUAL da tela
     *    /retaguarda/cores-sem-foto — a retaguarda marcava e a vitrine
     *    ignorava.
     * 2. ESTOQUE MÍNIMO POR COR (regra do dono, 13/08 à tarde): "toda
     *    variação (cor) com menos de 10 unidades no total desativa — e fica
     *    como regra". Cor de grade rala vende número quebrado e vira troca;
     *    ela SOME sozinha e VOLTA sozinha quando a reposição passar do piso.
     *    Medição na hora da regra: 210 das 554 cores no ar (38%), 1.078
     *    peças físicas, e 127 peças ficariam sem nenhuma cor (caem no
     *    caminho de esgotado que já existe). `ESTOQUE_MINIMO_COR` ajusta o
     *    piso sem deploy; `1` desliga (só a zerada some, como antes).
     *
     * As descartadas seguem no payload (`coresOcultas`, com motivo) pra
     * tela de cores listar — esgotamento não pode ser mistério.
     */
    const coresOcultas: Array<{
      nome: string; estoque: number; refDona: string; marcaDona: string | null; motivo: string;
      /** Só em `grade_furada`: os números que faltam pra cor voltar ao ar. */
      faltando?: string[];
    }> = [];
    const coresVisiveis = coresDetalhadas.filter((c) => {
      if (fichaPorCor.get(c.nome.toUpperCase())?.statusPublicacao === 'nao_publicar') {
        coresOcultas.push({
          nome: c.nome, estoque: c.estoque, refDona: c.refDona, marcaDona: c.marcaDona,
          motivo: 'nao_publicar',
        });
        return false;
      }
      if (c.estoque < LojaCatalogService.ESTOQUE_MINIMO_COR) {
        coresOcultas.push({
          nome: c.nome, estoque: c.estoque, refDona: c.refDona, marcaDona: c.marcaDona,
          motivo: 'estoque_baixo',
        });
        return false;
      }
      /**
       * 3. GRADE FURADA (regra do dono, 13/09/2026): cor com MAIS DE 2
       *    numerações zeradas sai do site e volta sozinha quando a reposição
       *    chega. A cliente plus size escolhe a cor e só então o número — cor
       *    de meia grade gasta o clique dela pra dizer "justo o seu não tem".
       *    Igual ao piso acima, o corte é DINÂMICO: nada é gravado e nada
       *    precisa ser republicado. Régua e medição em `common/grade-furada.ts`.
       */
      const grade = veredictoDaGrade(c.tamanhos);
      // Exceção por cor (dono, 13/12/2026): a cor listada em
      // `SITE_GRADE_FURADA_LIBERADAS` fica no ar mesmo furada. Só pula ESTA
      // régua — o "fora do site" e o piso de 10 já decidiram acima.
      if (grade.furada && !gradeLiberada([c.refDona, ref], c.nome)) {
        coresOcultas.push({
          nome: c.nome, estoque: c.estoque, refDona: c.refDona, marcaDona: c.marcaDona,
          motivo: 'grade_furada', faltando: grade.faltando,
        });
        return false;
      }
      return true;
    });

    /**
     * A PEÇA INTEIRA SAI DO SITE quando não sobra NENHUMA cor e pelo menos uma
     * foi escondida A MÃO (19/08/2026).
     *
     * Sem isto, marcar a única cor como "fora do site" tirava a bolinha e
     * zerava a grade, mas o CARD continuava na vitrine: a galeria cai no
     * acervo cru quando não sobra foto vendável (logo abaixo), e a listagem só
     * corta peça sem imagem. Dava um card fantasma — sem tamanho, sem preço
     * pra escolher — anunciando o que a retaguarda acabou de tirar do ar. Foi
     * o "coloquei fora do site, salvei, e não saiu" (dono, 19/08).
     *
     * ESGOTADO É OUTRA COISA: peça que zerou (ou cujas cores caíram abaixo do
     * piso) não vira `foraDoSite` — ela sai da vitrine pelo filtro de
     * `disponivel` na `catalogoDaVitrine` (dono, 19/08) e VOLTA SOZINHA quando
     * repõe. Aqui só se marca o que uma pessoa mandou sair.
     */
    const foraDoSite =
      coresDetalhadas.length > 0 &&
      coresVisiveis.length === 0 &&
      coresOcultas.some((c) => c.motivo === 'nao_publicar');

    /**
     * NOVIDADE POR COR (dono, 12/12/2026) — "chegou reposição no off white e
     * vermelho; quero subir só essas cores, não o produto inteiro".
     *
     * A decisão de cima (`novidade`) é a da PEÇA INTEIRA (idade ou marcação
     * de todas as cores). Aqui entra o carimbo por cor (`novidadeCores`): cada
     * cor VISÍVEL sai com o próprio `lancamento`, e a peça está em Novidades
     * quando pelo menos uma cor visível está. A listagem de novidades recorta
     * as cores que ficaram de fora (`recortarCoresDaNovidade`, em `listar`).
     */
    const novidadePeca = coresDetalhadas.length > 0
      ? decidirNovidadeDaPeca(
          {
            publicadoEm: site?.publicadoEm,
            novidadeEm: site?.novidadeEm,
            novidadeCores: site?.novidadeCores,
          },
          coresVisiveis.map((c) => c.nome),
        )
      : null;
    const coresDaVitrine = novidadePeca
      ? coresVisiveis.map((c) => ({
          ...c,
          /** Esta COR está em Novidades agora (badge "novo" do card da cor). */
          lancamento: novidadePeca.cores.get(chaveDaCor(c.nome)) ?? novidade.lancamento,
        }))
      : coresVisiveis;
    const lancamentoDaPeca = novidadePeca ? novidadePeca.lancamento : novidade.lancamento;
    const motivoDaNovidade = novidadePeca ? novidadePeca.motivo : novidade.motivo;

    /**
     * Com cor escondida, TOTAL e GRADE exibidos têm que ser o que dá pra
     * COMPRAR — "91 no 46" contando cor invisível é a mentira da VOGUE ao
     * contrário. Peça SEM cor cadastrada (linhas do ERP sem cor) não tem
     * bolinha pra filtrar: mantém os números crus.
     */
    const temCores = coresDetalhadas.length > 0;
    const estoqueExibido = temCores
      ? coresVisiveis.reduce((s, c) => s + (c.estoque || 0), 0)
      : estoqueTotal;
    const porTamanhoVisivel = new Map<string, number>();
    for (const c of coresVisiveis) {
      for (const t of c.tamanhos) {
        porTamanhoVisivel.set(t.label, (porTamanhoVisivel.get(t.label) || 0) + (t.estoque || 0));
      }
    }
    const tamanhosExibidos = temCores
      ? Array.from(porTamanhoVisivel.entries())
          .sort((a, b) => ordemTam(a[0]) - ordemTam(b[0]))
          .map(([label, est]) => ({ label, estoque: est, disponivel: est > 0 }))
      : tamanhos;

    /**
     * A CAPA É DA COR QUE DÁ PRA COMPRAR (15/08/2026).
     *
     * A galeria chegava aqui ordenada por COR (`complementos`, `orderBy: cor
     * asc`), e a capa era simplesmente a primeira — alfabética. Quando a cor
     * que abre o alfabeto está escondida (`nao_publicar`, estoque abaixo do
     * piso, ou nem existe no ERP desta REF), o card anuncia uma peça que a
     * cliente não consegue comprar e a PDP abre com outra coisa na tela.
     *
     * O caso que abriu o assunto: a VLM-222 (lisa, R$ 139,90) tinha as fotos
     * do vestido ESTAMPADO — que é outra REF, a `VLM222EST`, de R$ 199,90 —
     * gravadas sob a REF dela. "ESTAMPA MARINHO" abre o alfabeto: a vitrine
     * inteira mostrava o estampado no preço da lisa. Medição na produção no
     * dia: **35 dos 721 cards** publicados tinham capa de cor fora de venda.
     *
     * Foto SEM cor (acervo antigo, foto de detalhe) fica: ela não promete cor
     * nenhuma. E se sobrar zero foto — peça cuja galeria inteira é de cor
     * escondida — vale o acervo cru, senão o card sumia da vitrine (a
     * listagem corta peça sem imagem) e escondê-lo é pior que a capa torta.
     */
    const coresVendaveis = new Set(coresVisiveis.map((c) => c.nome.trim().toUpperCase()));
    const soVendavel = fotos.filter((f) => {
      const cor = String(f.cor || '').trim().toUpperCase();
      return !cor || coresVendaveis.has(cor);
    });
    const fotosVendaveis = temCores && soVendavel.length ? soVendavel : fotos;

    // Comparador numérico de propósito: `.sort()` sem ele ordena Date como
    // STRING ("Mon Jul..." antes de "Thu Aug...") e o "mais recente" da peça
    // — que é o que ordena a página de Novidades — sai sorteado.
    const dataAlt = linhas
      .map((l) => l.dataAlt)
      .filter(Boolean)
      .sort((a, b) => new Date(a as any).getTime() - new Date(b as any).getTime())
      .slice(-1)[0] as Date | undefined;

    /**
     * CONTEÚDO DE VENDA vem da FICHA primeiro (itens 33 e 34).
     *
     * Ordem: ficha do CRM → cadastro do site (import do WooCommerce) → a
     * descrição CRUA do ERP. A crua é o último recurso de propósito: é texto
     * de etiqueta ("BLUSA FEM MC VISCOSE"), não título de vitrine — mas é
     * melhor que a peça aparecer sem nome nenhum.
     */
    const nomeDaFicha = String(ficha?.nomeCurto || '').trim();
    const descricaoDaFicha = String(ficha?.descricao || '').trim();

    /** JSON `[{id,nome}]` do cadastro → lista de nomes pro filtro e pra tela. */
    const nomesDe = (raw: any): string[] => {
      if (!raw) return [];
      try {
        const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!Array.isArray(arr)) return [];
        return arr.map((x: any) => String(x?.nome || x || '').trim()).filter(Boolean);
      } catch {
        return [];
      }
    };

    /**
     * Ordem do NOME: ficha → cadastro do site → descrição do ERP LIMPA → a
     * REF. A crua nunca entra inteira: ela carrega a cor de UMA variação, e
     * isso gruda "Preto" no nome de uma peça vinho.
     */
    const nomeVitrine =
      limparNomeVitrine(
        nomeDaFicha ||
          site?.nome ||
          nomeDaDescricaoErp(
            linhas[0]?.descricao,
            ref,
            Array.from(cores.keys()),
            linhas.find((l) => l.marca)?.marca,
          ) ||
          ref,
        ref,
        Array.from(cores.keys()),
        linhas.find((l) => l.marca)?.marca,
      ) || ref;

    /**
     * CLASSIFICAÇÃO DERIVADA PELO NOME (caso 407012, 13/08): a primeira peça
     * nascida no sistema chegou publicada com categoria NULA — visível na PDP
     * e invisível em TODO menu do site. O fallback aplica em LEITURA as
     * mesmas regras do lote de 10/08 (classificar-em-massa). Escolha humana
     * vence: só preenche o que o cadastro deixou vazio, e a subcategoria
     * derivada só vale dentro da MESMA categoria (nome que diz "blusa" não
     * pendura manga em cima de um cadastro que diz "vestidos").
     */
    const derivada = classificarPorNome(nomeVitrine);
    const categoria = site?.categoria ?? derivada?.categoria ?? null;
    const subcategoria =
      site?.subcategoria ??
      (derivada && derivada.categoria === categoria ? derivada.subcategoria : null);

    /**
     * CATEGORIAS EXTRAS — a peça também aparece nestas (campo `categoriasExtras`
     * do `SiteProduto`). Só o que o cadastro disser: aqui NÃO existe derivação
     * por nome como na principal, porque extra é decisão de campanha e
     * adivinhar encheria vitrine curada de peça avulsa.
     *
     * A principal sai da lista: repetida, ela faria a peça ser contada duas
     * vezes no card da categoria.
     */
    const categoriasExtras = [
      ...new Set(
        (Array.isArray(site?.categoriasExtras) ? site.categoriasExtras : [])
          .map((c: any) => this.slugTaxonomia(c))
          .filter((c: string) => c && c !== this.slugTaxonomia(categoria)),
      ),
    ];
    const subcategoriasExtras = [
      ...new Set(
        (Array.isArray(site?.subcategoriasExtras) ? site.subcategoriasExtras : [])
          .map((c: any) => this.slugTaxonomia(c))
          .filter((c: string) => c && c !== this.slugTaxonomia(subcategoria)),
      ),
    ];

    return {
      ref,
      slug: site?.slug || `ref-${ref.toLowerCase()}`,
      nome: nomeVitrine,
      /**
       * RESUMO DA FICHA na frente do `descricaoCurta` (12/08): a curta veio do
       * WooCommerce e costuma ser a primeira frase da descrição gigante; o
       * resumo é o texto destilado (2-3 frases) que a IA extraiu do que já
       * existia. Quando não há resumo, nada muda.
       */
      descricaoCurta: String(ficha?.resumo || '').trim() || site?.descricaoCurta || null,
      descricaoCompleta: descricaoDaFicha || site?.descricaoCompleta || null,
      /**
       * FICHA TÉCNICA — `[{rotulo,valor}]`: forro, transparência, decote,
       * manga, comprimento. É o que a cliente plus size pergunta e o parágrafo
       * de venda escondia.
       */
      fichaTecnica: this.lerLista(ficha?.fichaTecnica)
        .filter((i: any) => i?.rotulo && i?.valor)
        .map((i: any) => ({ rotulo: String(i.rotulo), valor: String(i.valor) })),
      /**
       * PROVA SOCIAL REAL: peças desta família já vendidas, somando loja
       * física, site e o histórico importado do ERP antigo. Número cru — quem
       * decide o piso de exibição é a vitrine, num lugar só.
       */
      vendas,
      marca: linhas.find((l) => l.marca)?.marca ?? null,
      // Categoria COMERCIAL: cadastro do site primeiro; sem ele, a derivada
      // pelo nome (ver bloco acima). O grupo do Giga vai separado: é
      // classificação fiscal, não serve pro menu da loja.
      categoria,
      /**
       * Segundo nível da árvore do site ("Blusas" → "Manga curta"). Sai aqui
       * porque a PDP começa o feed de descoberta pela subcategoria da peça que
       * a cliente está vendo — sem este campo ela não saberia onde está.
       */
      subcategoria,
      /** As vitrines EXTRAS desta peça — ver `listar`, que filtra por todas. */
      categoriasExtras,
      subcategoriasExtras,
      grupoErp: linhas.find((l) => l.categoria)?.categoria ?? null,

      preco,
      /** "De" riscado: preço cheio nos 50%, ou o preço ANTERIOR da própria
       *  loja (histórico de edição) quando o preço caiu. null = sem queda. */
      precoDe,
      /** Vazio = preço único. Com 2+, o site mostra os dois: "44–54" e "56–60". */
      faixasPreco,
      // Pix e parcelamento são convenção da marca (5% / 12x), não dado do ERP.
      precoPix: preco > 0 ? Number((preco * 0.95).toFixed(2)) : null,
      parcelamento: preco > 0 ? { vezes: 12, valor: Number((preco / 12).toFixed(2)) } : null,

      cores: coresDaVitrine,
      /** Cores escondidas (ficha ou estoque mínimo) — a tela de cores lista. */
      coresOcultas,
      /**
       * OS NOMES DE COR DA GRADE, com estoque ou sem (13/09/2026).
       *
       * `cores` acima é o que dá pra COMPRAR — e some inteiro quando a peça
       * zera, porque cor zerada é cortada antes de virar bolinha. A vitrine
       * quer exatamente isso; o FEED não: cor é atributo da peça, e quem diz
       * "agora não" lá é o `availability`. Sem esta lista as 145 esgotadas
       * saíam pro Google sem `<g:color>` (ver `common/atributos-do-feed.ts`).
       *
       * Cru de propósito: quem decide o que fazer com ele é quem consome.
       * Ninguém na vitrine lê este campo.
       */
      coresDaGrade: Array.from(cores.keys()).sort((a, b) => a.localeCompare(b, 'pt-BR')),
      /**
       * A GRADE CRUA — o par do `coresDaGrade`, e pelo mesmo motivo.
       *
       * `tamanhos` acima é a grade EXIBIDA: quando a peça tem cor, ela é
       * montada a partir das cores VISÍVEIS, então some inteira se a única cor
       * caiu abaixo do piso (`ESTOQUE_MINIMO_COR`) ou foi marcada "não
       * publicar" — e aí a peça sai `disponivel:false` com peça na arara. A
       * ref 13374 (9 em PRETO) é o caso: 135 das 145 ofertas sem `<g:size>`
       * eram isto, não estoque zero.
       */
      tamanhosDaGrade: tamanhos,
      /**
       * Peça tirada do ar pela retaguarda (nenhuma cor sobrou e alguém marcou
       * "fora do site"). Fica NO catálogo montado de propósito — a tela de
       * cores precisa listá-la pra dar como republicar, e a PDP abre por link
       * direto —, mas `catalogoDaVitrine()` a corta de tudo que é vitrine.
       */
      foraDoSite,
      tamanhos: tamanhosExibidos,
      estoqueTotal: estoqueExibido,
      disponivel: estoqueExibido > 0,

      /**
       * FOTO PRÓPRIA VENCE (decisão 30/07): o R2 é da Lurd's; o que veio do
       * WC é só o resto do acervo até a migração de imagem terminar.
       *
       * 🚨 E O RESTO DO ACERVO MORREU EM 27/08/2026 (medido em 14/09).
       *
       * Este fallback lê `site_produto.imagens`, o que o import trouxe do
       * WooCommerce. Enquanto a KingHost servia o WordPress, era acervo de
       * verdade. Depois que ela APAGOU o site, virou link que responde 403 —
       * e o fallback continuou entregando: **48 peças publicadas** saíam com
       * a galeria inteira quebrada, nas DUAS pontas (o `<g:image_link>` de 48
       * itens do feed do Google e do Meta, mais 152 fotos extras, E o HTML da
       * PDP, que servia a mesma URL pra cliente).
       *
       * `fotosVivas` mata a foto morta e PROMOVE a próxima válida. Quando não
       * sobra nenhuma, a peça fica sem `imagens` de propósito: o
       * `montarCatalogo` já corta peça sem foto da vitrine (item 39) e o feed
       * sai da mesma lista, então ela também não vira item reprovado no
       * Merchant. Medido: das 48, **todas as 48** ficam sem nenhuma foto — não
       * há uma única capa pra promover, porque nenhuma delas tem linha no R2.
       * A saída pra elas é FOTO NOVA, não remendo de URL (ver
       * `common/foto-viva.ts`).
       */
      imagens: fotosVendaveis.length
        ? fotosVendaveis.map((f) => ({ src: f.url, alt: `${site?.nome || ref}${f.cor ? ` ${f.cor}` : ''}`, tipo: 'imagem', cor: f.cor ?? null, origem: 'flow' }))
        : acervoWc.map((i: any) => ({ ...i, origem: 'wc' })),
      /**
       * Quantas fotos desta peça foram DESCARTADAS por serem do WordPress
       * apagado — a soma das duas fontes (R2 e acervo do WC).
       *
       * Existe pra que "peça sem foto" não vire vazio calado: com este número
       * o `montarCatalogo` distingue a peça que NUNCA foi fotografada da peça
       * que TINHA galeria e perdeu o servidor. São duas pendências
       * operacionais diferentes — a segunda é fila de fotografia com peça
       * conhecida, não cadastro esquecido.
       */
      fotosMortasDescartadas,
      seo: site?.seo ?? null,

      // Ficha de caimento (Lurd's Fit AI) — alimenta filtro e recomendação
      modelagem: nomesDe(ficha?.modelagens)[0] ?? fit?.modelagem ?? null,
      elastano: fit?.elastano ?? null,
      caimento: fit?.caimento ?? null,
      composicao: fit?.composicao ?? null,
      medidas: fit?.medidas ?? null,

      /**
       * ATRIBUTOS DA FICHA — o que os 7 eixos do menu filtram (item 44).
       * Vinham só do `fit_product` (a camada antiga de IA); a ficha do CRM é
       * quem tem o dado digitado por gente.
       */
      tecido: ficha?.tecidoNome ?? null,
      colecao: ficha?.colecaoNome ?? null,
      ocasioes: nomesDe(ficha?.ocasioes),
      modelagens: nomesDe(ficha?.modelagens),
      /** 'nao' | 'pouco' | 'muito' — a pergunta que a cliente plus size mais faz. */
      elasticidade: ficha?.elasticidade ?? null,

      /**
       * TABELA DE MEDIDAS (itens 42 e 49) — grade do cadastro, com o ajuste
       * daquela peça por cima. O ajuste sobrescreve LINHA A LINHA: a grade é
       * template da modelagem, e a peça específica sempre foge em algum ponto.
       */
      gradeMedidas: this.montarGrade(ficha),

      destaque: !!site?.destaque,
      /**
       * NOVIDADE É IDADE, NÃO ETIQUETA (dono, 13/08). O critério antigo era a
       * tag "Novidade" herdada do WooCommerce — editorial do site velho que
       * nunca expirava: regata de meses atrás ficava em "Novidades" pra
       * sempre, e peça recém-publicada sem a tag nunca entrava. Agora:
       * publicou (1ª venda) há até `NOVIDADE_DIAS` dias = novidade; envelheceu =
       * sai sozinha. Janela via env (dono 16/08 escolheu 60): tunar sem deploy.
       *
       * Desde 27/11 há a SEGUNDA porta, a marcação na mão (`novidadeEm`), pra
       * peça nova com cadastro antigo — com a MESMA janela. Ver `novidade`.
       */
      lancamento: lancamentoDaPeca,
      /** 'manual' | 'idade' | null — por que está (ou não) em Novidades. */
      novidadeMotivo: motivoDaNovidade,
      /** Quando a retaguarda marcou "chegou hoje"; null = nunca, ou tirada. */
      novidadeEm: site?.novidadeEm ?? null,
      /**
       * NOVIDADE POR COR (12/12): `true` = a peça está em Novidades só com
       * ALGUMAS cores (cada cor carrega o próprio `lancamento`); o carimbo
       * mais recente das cores entra na ordem da página.
       */
      novidadeSoAlgumasCores: !!novidadePeca?.soAlgumasCores,
      novidadeCorEm: novidadePeca?.novidadeCorEm ? new Date(novidadePeca.novidadeCorEm) : null,
      /**
       * PROMOÇÃO = TEM DESCONTO DE VERDADE (dono, 15/08). É este campo que
       * monta o Outlet (`?promocao=1`).
       *
       * A marca `site.promocao` sozinha NÃO entra mais. Ela veio do `on_sale`
       * do WooCommerce no import, e o preço promocional não veio junto: em
       * 15/08 o Outlet tinha 49 peças e **1** com "de/por" — as outras 48
       * anunciavam desconto mostrando preço cheio. A marca continua no
       * cadastro (e a retaguarda continua podendo usá-la), mas quem decide o
       * que é "promoção" pra cliente é o desconto existir.
       *
       * Peça que a loja quer no Outlet sem cair na campanha tem UM caminho
       * honesto (26/08): baixar o preço DA LOJA no editor de produtos — o
       * "de/por" nasce do histórico e a peça entra aqui sozinha. (O
       * `precoPromo` de site morreu; pôr a peça na campanha "na mão" é em
       * /retaguarda/promocoes-config, porque vale no caixa também.)
       */
      promocao: precoDe != null && precoDe > preco,
      /**
       * A marca do cadastro segue viva, com o nome do que ela é: uma SELEÇÃO
       * da loja. Ela ainda rende o selo "Preço especial" no card — só não
       * fabrica mais uma aba de promoção sem preço promocional.
       */
      selecaoComercial: !!site?.promocao,
      /** Por que caiu (ou não) — a retaguarda precisa poder explicar o preço. */
      promoMotivo: motivoCampanha,
      atualizadoEm: dataAlt ?? null,
      /** Quando a peça entrou no ar — o eixo da ordenação "novidades". */
      publicadoEm: site?.publicadoEm ?? null,

      // Fiscal (pro checkout futuro) — do ERP, nunca digitado
      fiscal: { ncm: linhas.find((l) => l.ncm)?.ncm ?? null, cst: linhas.find((l) => l.cst)?.cst ?? null },

      // Cadastro duplicado (mesma cor+tamanho em códigos diferentes). Vai no
      // payload pra retaguarda REPORTAR — o site ignora, mas alguém tem que
      // limpar o cadastro: código duplicado é etiqueta ambígua no bipe.
      duplicidades: duplicadas,

      // Só as variações que sobreviveram ao dedupe — é o que o carrinho e a
      // separação enxergam.
      variacoes: unicas.map((l) => ({
        sku: l.codigo,
        cor: l.cor,
        tamanho: l.tamanho,
        ean: l.ean,
        preco: l.preco,
        estoque: l.estoque,
        disponivel: (l.estoque || 0) > 0,
      })),
    };
  }

  /**
   * Grade de medidas da peça: template da modelagem + ajuste próprio.
   *
   * O ajuste sobrescreve por TAMANHO, não o objeto inteiro — a grade é o
   * template (ex.: "Reta P/M/G"), e a peça foge dele em um ou dois pontos.
   * Trocar tudo obrigaria a redigitar a grade toda pra mudar um busto.
   */
  private montarGrade(ficha: any): Array<Record<string, any>> | null {
    const ler = (raw: any): any[] => {
      if (!raw) return [];
      try {
        const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return Array.isArray(v) ? v : [];
      } catch {
        return [];
      }
    };

    const base = ler(ficha?.gradeMedidas?.linhas);
    const ajuste = ler(ficha?.medidasAjuste);
    if (!base.length && !ajuste.length) return null;

    const chave = (l: any) => String(l?.tamanho ?? l?.label ?? '').trim().toUpperCase();
    const porTamanho = new Map<string, any>();
    for (const l of base) porTamanho.set(chave(l), { ...l });
    for (const l of ajuste) {
      const k = chave(l);
      porTamanho.set(k, { ...(porTamanho.get(k) ?? {}), ...l });
    }
    const linhas = Array.from(porTamanho.values());
    return linhas.length ? linhas : null;
  }

  /**
   * As tabelas de medida ativas, prontas pro guia de tamanhos do site.
   *
   * Devolve só grade com LINHA — grade cadastrada e vazia vira tabela em
   * branco na tela, que é pior que não ter a seção: a cliente conclui que a
   * loja não sabe as próprias medidas.
   */
  async gradesMedidas() {
    const grades: any[] = await (this.prisma as any).gradeMedidas
      .findMany({ where: { ativo: true }, orderBy: { nome: 'asc' } })
      .catch(() => []);

    const itens = grades
      .map((g) => {
        let linhas: any[] = [];
        try {
          const v = JSON.parse(String(g.linhas || '[]'));
          if (Array.isArray(v)) linhas = v;
        } catch {
          /* grade com JSON torto não derruba o guia inteiro */
        }
        return { nome: g.nome, observacao: g.observacao ?? null, linhas };
      })
      .filter((g) => g.linhas.length > 0);

    return { itens };
  }

  /**
   * JSON de texto do banco → lista. Devolve vazio em qualquer defeito: campo
   * torto de uma peça não pode derrubar a montagem do catálogo inteiro.
   */
  private lerLista(raw: any): any[] {
    if (!raw) return [];
    try {
      const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  }

  /** Carrega curadoria + ficha de caimento de um conjunto de REFs. */
  private async complementos(refs: string[]) {
    const [sites, fits, fotos, fichas] = await Promise.all([
      (this.prisma as any).siteProduto.findMany({ where: { ref: { in: refs } } }),
      (this.prisma as any).fitProduct.findMany({ where: { ref: { in: refs } } }),
      // Fotos próprias (R2) — o mesmo acervo que a Live já usa.
      // `ordem` primeiro: é ela que define a capa da cor (a galeria da tela
      // master é ordenável). `createdAt` só desempata.
      (this.prisma as any).productPhoto.findMany({
        where: { ref: { in: refs } },
        orderBy: [{ cor: 'asc' }, { ordem: 'asc' }, { createdAt: 'asc' }],
      }),
      // Ficha do CRM: é de lá que vem a bolinha de cada cor.
      (this.prisma as any).produtoFicha.findMany({
        where: { ref: { in: refs } },
        // `gradeMedidas` junto: é a tabela de medidas da PDP (itens 42 e 49).
        // Sem o include, a peça chegava ao site sem medida nenhuma.
        include: { cores: true, gradeMedidas: true },
      }),
    ]);
    const porRefFotos = new Map<string, any[]>();
    for (const f of fotos as any[]) {
      const k = String(f.ref || '').toUpperCase();
      if (!porRefFotos.has(k)) porRefFotos.set(k, []);
      porRefFotos.get(k)!.push(f);
    }
    const porRefFichas = new Map<string, any[]>();
    for (const f of fichas as any[]) {
      const k = String(f.ref || '').toUpperCase();
      if (!porRefFichas.has(k)) porRefFichas.set(k, []);
      porRefFichas.get(k)!.push(f);
    }
    return {
      site: new Map<string, any>((sites as any[]).map((s) => [s.ref, s])),
      fit: new Map<string, any>((fits as any[]).map((f) => [f.ref, f])),
      fotos: porRefFotos,
      fichas: porRefFichas,
    };
  }

  /**
   * Ficha da peça. A chave é REF + MARCA, nunca REF sozinha: REF numérica é
   * reciclada entre fornecedores e pegar a ficha errada colocaria a bolinha
   * (e a descrição) de outra peça na página. Ver [[giga-ref-reciclada]].
   *
   * ⚠️ 06/08 — a última linha era `fichas.length === 1 ? fichas[0] : undefined`:
   * REF com DUAS fichas e nenhuma casando com a marca da peça devolvia
   * `undefined`, ou seja, **peça sem bolinha, sem título e sem vídeo no site**,
   * em silêncio. Combinado com a marca não-determinística do lado de quem
   * GRAVA a bolinha (`marcaDaFamilia`), era o par que produzia "a varredura
   * pintou e o site não mostra".
   *
   * Agora: marca exata primeiro (segue sendo a resposta certa); se não houver,
   * vale a ficha mais PREENCHIDA — que é justamente aquela onde a varredura
   * gravou. Melhor uma ficha da família do que peça pelada; e o log diz quando
   * o desempate aconteceu, porque a correção de verdade é limpar o cadastro.
   */
  private escolherFicha(fichas: any[] | undefined, marca?: string | null) {
    if (!fichas?.length) return undefined;
    const m = String(marca || '').trim().toUpperCase();
    if (m) {
      const exata = fichas.find((f) => String(f.marca || '').toUpperCase() === m);
      if (exata) return exata;
    }
    if (fichas.length === 1) return fichas[0];

    const preenchimento = (f: any) =>
      ((f?.cores ?? []) as any[]).filter((c) => c?.corHex || c?.tituloComercial).length;
    const melhor = [...fichas].sort(
      (a, b) =>
        preenchimento(b) - preenchimento(a) ||
        String(a.marca || '').localeCompare(String(b.marca || '')),
    )[0];

    // Mesmo remédio do aviso de variação duplicada: acumula e o resumo sai
    // UMA vez por montagem (reportarFichasSemMarca), não uma linha por REF.
    this.fichasSemMarcaDaRodada.push({
      ref: String(fichas[0]?.ref ?? '?'),
      fichas: fichas.length,
      marcaDaPeca: m || '—',
      marcaUsada: String(melhor?.marca ?? '?'),
    });
    return melhor;
  }

  /**
   * TODAS AS PEÇAS PUBLICADAS, MONTADAS — com cache de 60s.
   *
   * Montar o catálogo custa uma query nas REFs publicadas, uma nas variações
   * do ERP e uma rodada de `montarPeca` por peça. Antes isso acontecia A CADA
   * requisição de listagem, com o recorte (categoria/subcategoria) aplicado no
   * `where` — barato pra UMA página de categoria, caro pro feed infinito da
   * PDP, que pede página atrás de página.
   *
   * O TTL é o MESMO da borda do site (`revalidate: 60` no BFF), então nada
   * fica mais velho do que já ficava: o que muda é quantas vezes o Postgres é
   * lido pra entregar a mesma resposta.
   *
   * `catalogoEmVoo` é o guarda contra estouro: N requisições chegando com o
   * cache frio esperam a MESMA montagem em vez de dispararem N montagens.
   *
   * ── O QUE MUDOU EM 22/08/2026 ──
   *
   * O cache é preguiçoso, mas o site tem visita o tempo todo — então na
   * prática ele virava um job de minuto em minuto, **1.440 montagens por dia**,
   * mudando o catálogo ou não. Duas correções:
   *
   * 1. O `carimbarPublicadoEm()` saiu daqui. Ele fazia DOIS `UPDATE` no
   *    Postgres antes de cada montagem — um deles com subconsulta correlata em
   *    `product_photos` por linha. Quase sempre atualizava ZERO linhas (o
   *    `WHERE publicado_em IS NULL` raramente casa), mas o banco varria pra
   *    descobrir isso, de minuto em minuto, pra sempre. Agora só roda quando
   *    existe peça pra carimbar — e a conferência é um `count` barato.
   *
   * 2. Montagem só acontece se o catálogo MUDOU. Antes de refazer o trabalho
   *    inteiro, compara uma impressão digital barata (quantas peças publicadas
   *    e qual a alteração mais recente). Igual à da montagem anterior = o
   *    resultado seria idêntico, então revalida o cache e pronto.
   */
  private async catalogoPublicado(): Promise<any[]> {
    if (this.cacheCatalogo && Date.now() - this.cacheCatalogo.at < this.TTL_CATALOGO) {
      return this.cacheCatalogo.pecas;
    }
    if (this.catalogoEmVoo) return this.catalogoEmVoo;

    this.catalogoEmVoo = this.montarSeMudou()
      .then((pecas) => {
        this.cacheCatalogo = { at: Date.now(), pecas };
        return pecas;
      })
      .finally(() => {
        this.catalogoEmVoo = null;
      });
    return this.catalogoEmVoo;
  }

  /** Impressão digital do catálogo na última montagem de verdade. */
  private digitalDoCatalogo = '';

  /**
   * Refaz a montagem só se algo mudou. Se nada mudou, devolve o que já estava
   * em memória e só reestampa a validade.
   *
   * A impressão digital é deliberadamente BARATA — um `count` e um `max` sobre
   * `site_produto`, ambos servidos por índice — porque ela roda no lugar de um
   * trabalho caro. Se ela custasse caro não haveria economia.
   *
   * Cobre: publicar/despublicar peça, e qualquer edição da ficha (o
   * `updated_at` sobe). Não cobre mudança que nasce FORA de `site_produto` —
   * foto nova, estoque, preço. Por isso o `TTL_FUNDO` continua existindo:
   * a cada 10 minutos remonta de qualquer jeito, mudando ou não. Ou seja, o
   * pior atraso de um preço novo na vitrine é o mesmo TTL de sempre pra quem
   * publica, e 10 min pro resto — contra as 1.440 montagens/dia de antes.
   */
  private async montarSeMudou(): Promise<any[]> {
    const cacheado = this.cacheCatalogo?.pecas;
    if (cacheado?.length) {
      try {
        const digital = await this.digitalAtual();
        const dentroDoTeto =
          Date.now() - (this.montadoEm || 0) < LojaCatalogService.TTL_FUNDO;
        if (digital && digital === this.digitalDoCatalogo && dentroDoTeto) {
          return cacheado; // nada mudou — o resultado seria idêntico
        }
      } catch (err) {
        // Impressão digital é otimização, não regra: se falhar, monta.
        this.logger.warn(`[catalogo] impressão digital falhou, remontando: ${String(err)}`);
      }
    }

    await this.carimbarSeNecessario();
    const pecas = await this.eventLoop.medir('catalogo:montar', () => this.montarCatalogo());
    this.montadoEm = Date.now();
    try {
      this.digitalDoCatalogo = (await this.digitalAtual()) || '';
    } catch {
      this.digitalDoCatalogo = ''; // sem digital, a próxima remonta — é o comportamento antigo
    }
    return pecas;
  }

  /** Teto: remonta de tempos em tempos mesmo sem mudança em `site_produto`. */
  private static readonly TTL_FUNDO = 10 * 60_000;
  private montadoEm = 0;

  private async digitalAtual(): Promise<string | null> {
    const linhas: any[] = await this.prisma.$queryRawUnsafe(
      `SELECT COUNT(*)::text AS n, COALESCE(MAX(updated_at), MAX(synced_at))::text AS ult
         FROM site_produto WHERE publicado = true`,
    );
    const r = linhas?.[0];
    if (!r) return null;
    /**
     * A CAMPANHA ENTRA NA DIGITAL (15/09). A trava do carrinho lê a régua na
     * hora; se a vitrine esperasse o teto de 10 min, a peça que a vendedora
     * acabou de tirar da campanha seguiria anunciada com desconto e o checkout
     * recusaria o pedido por "preço subiu". A régua está em memória — ler a
     * assinatura dela não custa ida ao banco. É a assinatura da régua DO SITE
     * (`paraSite()`): marcar/desmarcar "vale no site" remonta a vitrine.
     */
    const campanha = (await this.promoCampanha.regra()).paraSite().assinatura;
    return `${r.n}|${r.ult ?? ''}|${campanha}`;
  }

  /**
   * O carimbo de `publicado_em` só quando há o que carimbar.
   *
   * Antes rodava em TODA montagem. O `count` abaixo é servido por índice e
   * responde em microssegundos; os dois `UPDATE` que ele evita varrem
   * `site_produto` e, num deles, `product_photos` por linha.
   */
  private async carimbarSeNecessario(): Promise<void> {
    try {
      const linhas: any[] = await this.prisma.$queryRawUnsafe(
        `SELECT COUNT(*)::int AS n FROM site_produto
          WHERE publicado = true AND publicado_em IS NULL`,
      );
      if (!Number(linhas?.[0]?.n)) return;
      await this.carimbarPublicadoEm();
    } catch (err) {
      this.logger.warn(`[catalogo] conferência do carimbo falhou: ${String(err)}`);
    }
  }

  /**
   * O QUE A VITRINE MOSTRA — o catálogo montado MENOS as peças que a
   * retaguarda tirou do ar (`foraDoSite`: nenhuma cor sobrou e alguém marcou
   * "fora do site" na ficha) e MENOS as esgotadas.
   *
   * ESGOTADO SAI (ordem do dono, 19/08 — reverte o item 37 de 04/08, que
   * mostrava a peça riscada por último). `SITE_MOSTRA_ESGOTADO=1` volta o
   * comportamento antigo sem deploy. Quando a peça repõe estoque ela volta
   * sozinha — o corte é dinâmico, ninguém precisa republicar.
   *
   * Vale pra tudo que EXIBE peça pra cliente: listagem/busca, feed da PDP,
   * coleção curada, look. Fica de fora de propósito quem precisa VER o que
   * está escondido — a tela de cores (é lá que se republica), a PDP por link
   * direto (cliente que guardou o link vê "esgotado", não um 404) e o feed do
   * Meta (`incluirEsgotado`, que manda a peça como out-of-stock).
   */
  private async catalogoDaVitrine(opts?: { incluirEsgotado?: boolean }): Promise<any[]> {
    const pecas = (await this.catalogoPublicado()).filter((p: any) => !p.foraDoSite);
    if (opts?.incluirEsgotado || process.env.SITE_MOSTRA_ESGOTADO === '1') return pecas;
    return pecas.filter((p: any) => p.disponivel);
  }

  /**
   * CARIMBO DE "QUANDO ENTROU NO AR" — idempotente, roda junto da remontagem
   * do catálogo (no máximo 1×/60s) e só toca quem está publicado SEM carimbo.
   *
   * É a fundação do "Novidades" automático (dono, 13/08): peça nova publicada
   * ganha `publicado_em` em até um minuto, sem caçar cada tela e sync que
   * escreve `publicado = true`. O backfill do acervo usa a PRIMEIRA foto R2
   * da REF (é quando a peça passou a existir pro site de verdade) e cai pro
   * `synced_at` quando não há foto — roda uma vez, vira data fixa, envelhece
   * e sai de Novidades sozinha.
   */
  private async carimbarPublicadoEm(): Promise<void> {
    try {
      // 1) Idade REAL pela PRIMEIRA VENDA (a foto/sync sobem no lançamento e faziam
      //    peça velha virar novidade). Só toca quem ainda está sem carimbo.
      await this.aplicarIdadePorVenda(true);
      // 2) Sobrou sem venda = peça nova de verdade (ainda não vendeu): foto/sync =
      //    recente = novidade, o que é correto. (Fase 2: trocar por data de cadastro.)
      await this.prisma.$executeRawUnsafe(
        `UPDATE site_produto sp
            SET publicado_em = COALESCE(
              (SELECT MIN(pp.created_at) FROM product_photos pp WHERE pp.ref = sp.ref),
              sp.synced_at,
              NOW()
            )
          WHERE sp.publicado = true AND sp.publicado_em IS NULL`,
      );
    } catch (err) {
      // Sem carimbo o catálogo continua de pé — só o "Novidades" fica manco.
      this.logger.warn(`carimbo de publicado_em falhou: ${String(err)}`);
    }
  }

  /**
   * QUANTAS PEÇAS DESTA FAMÍLIA JÁ SAÍRAM — loja física + site + live.
   *
   * É a prova social que a loja PODE mostrar: número verdadeiro, conferível no
   * próprio caixa. A alternativa que estava no ar até 06/08 era depoimento
   * inventado, com as mesmas quatro frases em toda peça — removido, e não
   * volta ([[prova-social-e-ficha-por-ia]]).
   *
   * TRÊS fontes, porque a rede vendeu em três sistemas ao longo do tempo:
   *
   * - `giga_caixa_mov` — o caixa do ERP antigo, IMPORTADO pro Postgres:
   *   02/01/2025 a 12/08/2026, 227 mil peças. É a maior parte do histórico e
   *   some se a conta olhar só pro Flow.
   * - `pdv_sale_items` — o PDV do Flow. Definição de venda válida IGUAL à do
   *   motor de comissão (finalizada, fora do treino, sem MARCADO — marcado é
   *   "provar em casa", não venda). Critério próprio faria este número não
   *   bater com o de nenhuma outra tela.
   * - `order_items` — pedido do site e da live; guarda SKU (código), não REF,
   *   então casa pelo espelho do catálogo.
   *
   * ⚠️ DUPLA CONTAGEM: enquanto o Giga esteve de pé, o PDV do Flow gravava a
   * venda NOS DOIS (o outbox replicava no caixa). Essas linhas carregam
   * `obs_pedido` começando em "flowops" — 18.421 delas, desde 07/05/2026, que
   * batem com as 18.530 peças do `pdv_sale_items`. Sem excluí-las, todo o
   * período de convivência contaria em dobro.
   *
   * Soma por REF-BASE: as cores da peça são REFs irmãs e a cliente lê "esta
   * peça", não "esta cor". Devolução entra com quantidade negativa e abate.
   *
   * Cache PRÓPRIO de 10 min: o histórico quase não muda de um minuto pro
   * outro, e são ~1,2s de agregação que não precisam entrar em toda remontagem
   * do catálogo.
   */
  private cacheVendas: { at: number; mapa: Map<string, number> } | null = null;
  private readonly TTL_VENDAS = 10 * 60_000;

  /**
   * PREÇO ANTERIOR POR CÓDIGO — a memória de onde nasce o "de/por" (26/08).
   *
   * Toda edição de preço fica em `product_edit_audit` (field='PRECO',
   * ANTES→DEPOIS, gravada pelo editor de produtos). Aqui sai a última mudança
   * de cada código dentro da janela `SITE_PRECO_DE_DIAS` (90 dias): o
   * `old_value` é o preço que a loja praticava antes. Quem decide se vira
   * âncora é o `montarPeca` (só quando anterior > atual — aumento não é
   * promoção). Código normalizado SEM zeros à esquerda, igual ao espelho.
   *
   * Cache próprio de 10 min no molde do `vendasPorFamilia`: o histórico muda
   * quando alguém edita preço, não a cada remontagem do catálogo.
   */
  private cachePrecoAnterior: { at: number; mapa: Map<string, number> } | null = null;
  private readonly TTL_PRECO_ANTERIOR = 10 * 60_000;

  /**
   * PREÇO "DE" REGISTRADO por código (dono, 26/08 — `product.precoDe`): a
   * âncora que a retaguarda declarou ao fazer a promoção. Vence o histórico
   * automático quando existe; quem valida "DE > POR" é o `montarPeca` (âncora
   * velha, menor que o preço atual, é ignorada). Mesmo cache/TTL do histórico.
   */
  private cachePrecoDeReg: { at: number; mapa: Map<string, number> } | null = null;

  private async precoDeRegistradoPorCodigo(): Promise<Map<string, number>> {
    if (this.cachePrecoDeReg && Date.now() - this.cachePrecoDeReg.at < this.TTL_PRECO_ANTERIOR) {
      return this.cachePrecoDeReg.mapa;
    }
    const mapa = new Map<string, number>();
    try {
      const rows: Array<{ codigo: string; precoDe: any }> = await (this.prisma as any).product.findMany({
        where: { precoDe: { not: null } },
        select: { codigo: true, precoDe: true },
      });
      for (const r of rows) {
        const cod = String(r.codigo ?? '').trim().replace(/^0+/, '');
        const v = Number(r.precoDe);
        if (cod && isFinite(v) && v > 0) mapa.set(cod, Math.round(v * 100) / 100);
      }
    } catch (e: any) {
      this.logger.warn(`[catalogo] preço DE registrado indisponível: ${e?.message || e}`);
    }
    this.cachePrecoDeReg = { at: Date.now(), mapa };
    return mapa;
  }

  private async precoAnteriorPorCodigo(): Promise<Map<string, number>> {
    if (this.cachePrecoAnterior && Date.now() - this.cachePrecoAnterior.at < this.TTL_PRECO_ANTERIOR) {
      return this.cachePrecoAnterior.mapa;
    }
    const mapa = new Map<string, number>();
    try {
      const dias = Math.max(1, Number(process.env.SITE_PRECO_DE_DIAS || 90));
      // ⚠️ make_interval exige int explícito: o Prisma manda number como
      // bigint e o Postgres recusa (validado na produção em 26/08).
      const rows: Array<{ codigo: string; old_value: string | null }> = await this.prisma.$queryRawUnsafe(
        `SELECT DISTINCT ON (codigo) codigo, old_value
           FROM product_edit_audit
          WHERE field = 'PRECO' AND applied = true
            AND created_at >= NOW() - make_interval(days => $1::int)
          ORDER BY codigo, created_at DESC`,
        dias,
      );
      for (const r of rows) {
        const cod = String(r.codigo ?? '').trim().replace(/^0+/, '');
        const v = Number(r.old_value);
        if (cod && isFinite(v) && v > 0) mapa.set(cod, Math.round(v * 100) / 100);
      }
    } catch (e: any) {
      // Sem histórico o site continua vendendo pelo preço da loja — só perde
      // o riscado. Nunca pode derrubar a montagem do catálogo.
      this.logger.warn(`[catalogo] histórico de preço indisponível: ${e?.message || e}`);
    }
    this.cachePrecoAnterior = { at: Date.now(), mapa };
    return mapa;
  }

  private async vendasPorFamilia(): Promise<Map<string, number>> {
    if (this.cacheVendas && Date.now() - this.cacheVendas.at < this.TTL_VENDAS) {
      return this.cacheVendas.mapa;
    }
    const total = new Map<string, number>();
    const somar = (linhas: Array<{ ref: string; unidades: number }>) => {
      for (const l of linhas) {
        const base = refBaseOf(l.ref);
        if (!base) continue;
        total.set(base, (total.get(base) ?? 0) + (Number(l.unidades) || 0));
      }
    };
    try {
      const [historico, pdv, site] = await Promise.all([
        this.prisma.$queryRawUnsafe<Array<{ ref: string; unidades: number }>>(
          `SELECT UPPER(TRIM(p.ref)) AS ref, COALESCE(SUM(m.quantidade), 0)::int AS unidades
             FROM giga_caixa_mov m
             JOIN wincred_produtos p ON p.codigo = TRIM(m.codigo)
            WHERE COALESCE(m.obs_pedido, '') NOT LIKE 'flowops%'
              AND (m.marcado IS NULL OR TRIM(m.marcado) = '')
            GROUP BY 1`,
        ),
        this.prisma.$queryRawUnsafe<Array<{ ref: string; unidades: number }>>(
          `SELECT UPPER(TRIM(i.ref)) AS ref, COALESCE(SUM(i.qty), 0)::int AS unidades
             FROM pdv_sale_items i
             JOIN pdv_sales s ON s.id = i.sale_id
            WHERE i.ref IS NOT NULL
              AND s.status = 'finalized'
              AND s.is_training = false
              AND (s.payment_method IS NULL OR s.payment_method <> 'MARCADO')
            GROUP BY 1`,
        ),
        this.prisma.$queryRawUnsafe<Array<{ ref: string; unidades: number }>>(
          `SELECT UPPER(TRIM(p.ref)) AS ref, COALESCE(SUM(i.quantity), 0)::int AS unidades
             FROM order_items i
             JOIN orders o ON o.id = i.order_id
             JOIN wincred_produtos p ON p.codigo = TRIM(i.sku)
            WHERE o.status <> 'cancelled'
            GROUP BY 1`,
        ),
      ]);
      somar(historico);
      somar(pdv);
      somar(site);
      this.cacheVendas = { at: Date.now(), mapa: total };
    } catch (e: any) {
      // Prova social é acréscimo: se a contagem falha, a vitrine continua de
      // pé sem o selo. Não cacheia o erro — a próxima montagem tenta de novo.
      this.logger.warn(`[catalogo] vendas por família indisponíveis: ${e?.message || e}`);
    }
    return total;
  }

  /**
   * PRIMEIRA VENDA por REF-BASE (idade REAL da peça). Gêmeo de `vendasPorFamilia`
   * — mesmas 3 fontes e as MESMAS exclusões (dupla-contagem `flowops%`, marcado,
   * treino, pedido cancelado) — mas pega `MIN(data)` em vez de `SUM`.
   *
   * É o sinal de idade que substitui a data da FOTO (que subiu no lançamento e
   * fazia peça velha virar "novidade"). A peça é, no mínimo, tão velha quanto a
   * primeira vez que vendeu — monotônico ("nunca posterior ao nascimento").
   * Piso do espelho = 02/01/2025; peça vendida antes satura aí (segue > 30 dias,
   * então sai de Novidades igual). Cache próprio de 10 min (histórico quase não muda).
   */
  private cachePrimeiraVenda: { at: number; mapa: Map<string, number> } | null = null;

  private async primeiraVendaPorFamilia(): Promise<Map<string, number>> {
    if (this.cachePrimeiraVenda && Date.now() - this.cachePrimeiraVenda.at < this.TTL_VENDAS) {
      return this.cachePrimeiraVenda.mapa;
    }
    const mapa = new Map<string, number>();
    const menor = (linhas: Array<{ ref: string; dt: any }>) => {
      for (const l of linhas) {
        const base = refBaseOf(l.ref);
        if (!base || l.dt == null) continue;
        const t = new Date(l.dt).getTime();
        if (!Number.isFinite(t)) continue;
        const atual = mapa.get(base);
        if (atual === undefined || t < atual) mapa.set(base, t);
      }
    };
    try {
      const [historico, pdv, site] = await Promise.all([
        this.prisma.$queryRawUnsafe<Array<{ ref: string; dt: any }>>(
          `SELECT UPPER(TRIM(p.ref)) AS ref, MIN(m.data) AS dt
             FROM giga_caixa_mov m
             JOIN wincred_produtos p ON p.codigo = TRIM(m.codigo)
            WHERE COALESCE(m.obs_pedido, '') NOT LIKE 'flowops%'
              AND (m.marcado IS NULL OR TRIM(m.marcado) = '')
            GROUP BY 1`,
        ),
        this.prisma.$queryRawUnsafe<Array<{ ref: string; dt: any }>>(
          `SELECT UPPER(TRIM(i.ref)) AS ref, MIN(s.created_at) AS dt
             FROM pdv_sale_items i
             JOIN pdv_sales s ON s.id = i.sale_id
            WHERE i.ref IS NOT NULL
              AND s.status = 'finalized'
              AND s.is_training = false
              AND (s.payment_method IS NULL OR s.payment_method <> 'MARCADO')
            GROUP BY 1`,
        ),
        this.prisma.$queryRawUnsafe<Array<{ ref: string; dt: any }>>(
          `SELECT UPPER(TRIM(p.ref)) AS ref, MIN(o.created_at) AS dt
             FROM order_items i
             JOIN orders o ON o.id = i.order_id
             JOIN wincred_produtos p ON p.codigo = TRIM(i.sku)
            WHERE o.status <> 'cancelled'
            GROUP BY 1`,
        ),
      ]);
      menor(historico);
      menor(pdv);
      menor(site);
      this.cachePrimeiraVenda = { at: Date.now(), mapa };
    } catch (e: any) {
      this.logger.warn(`[catalogo] primeira venda por família indisponível: ${e?.message || e}`);
    }
    return mapa;
  }

  /**
   * Grava `publicado_em` = PRIMEIRA VENDA da família. `soNulos=true` (roda junto
   * da remontagem) só toca quem ainda não tem carimbo; `false` (re-carimbo one-off)
   * SOBRESCREVE o acervo todo. Peça SEM histórico de venda não é tocada — mantém a
   * data atual (foto/sync = recente = novidade, o que é correto pra peça nova).
   */
  private async aplicarIdadePorVenda(soNulos: boolean): Promise<number> {
    const idade = await this.primeiraVendaPorFamilia();
    if (!idade.size) return 0;
    const pub: Array<{ ref: string }> = await (this.prisma as any).siteProduto.findMany({
      where: soNulos ? { publicado: true, publicadoEm: null } : { publicado: true },
      select: { ref: true },
    });
    const refs: string[] = [];
    const datas: string[] = [];
    for (const row of pub) {
      const base = refBaseOf(row.ref);
      const t = base ? idade.get(base) : undefined;
      if (t === undefined) continue;
      refs.push(String(row.ref).trim().toUpperCase());
      datas.push(new Date(t).toISOString());
    }
    if (!refs.length) return 0;
    await this.prisma.$executeRawUnsafe(
      `UPDATE site_produto sp
          SET publicado_em = v.dt
         FROM unnest($1::text[], $2::timestamptz[]) AS v(ref, dt)
        WHERE UPPER(TRIM(sp.ref)) = v.ref
          AND sp.publicado = true
          ${soNulos ? 'AND sp.publicado_em IS NULL' : ''}`,
      refs,
      datas,
    );
    return refs.length;
  }

  /**
   * RE-CARIMBO one-off (admin): corrige o "peça velha como nova" reescrevendo
   * `publicado_em` de TODO o acervo pela PRIMEIRA VENDA. Depois estoura o cache do
   * catálogo (a vitrine/feed leem a nova ordem em ≤60s ou na próxima releitura).
   */
  async recarimbarIdadePorVenda(): Promise<{ atualizadas: number; comHistorico: number }> {
    const comHistorico = (await this.primeiraVendaPorFamilia()).size;
    const atualizadas = await this.aplicarIdadePorVenda(false);
    this.invalidarCache();
    // Avisa o site/feed (senão a vitrine e o /feed/meta.xml seguem no cache por até 1h).
    avisarVitrine(['catalogo', 'categorias', 'filtros', 'vitrine'], this.logger, 'recarimbo-idade');
    this.logger.log(`[catalogo] re-carimbo de idade: ${atualizadas} peças reescritas (${comHistorico} famílias com venda)`);
    return { atualizadas, comHistorico };
  }

  private async montarCatalogo(): Promise<any[]> {
    // 1) REFs publicadas (curadoria) — a lista de saída nunca é maior que isso
    const publicadas: any[] = await (this.prisma as any).siteProduto.findMany({
      where: { publicado: true }, select: { ref: true },
    });
    if (!publicadas.length) return [];
    const refsPub = publicadas.map((p) => p.ref);
    const publicada = new Set(refsPub.map((r) => String(r).trim().toUpperCase()));
    const basesPub = [...new Set(refsPub.map((r) => refBaseOf(r)))];

    /**
     * 2) Variações do ERP — DA FAMÍLIA, não só da REF publicada (12/08/2026).
     *
     * A cor virou REF nova no catálogo legado, e quase sempre só UMA delas foi
     * publicada. Medido na produção: 290 REFs irmãs existem no espelho sem
     * cadastro no site, segurando 297 cores — cores com FOTO no acervo e PEÇA
     * na arara, que simplesmente não existiam pro site.
     *
     * Aqui a consulta abre pra família inteira (mesma REF-BASE de alguma
     * publicada). Quem entra de fato é decidido embaixo: cor de irmã sem
     * cadastro só vale com foto e estoque — publicar por tabela encheria a
     * vitrine de peça morta.
     */
    const linhas: LinhaErp[] = await this.prisma.$queryRawUnsafe(
      `${this.SQL_VARIACOES}
         AND (UPPER(TRIM(p.ref)) = ANY($1) OR ${LojaCatalogService.SQL_REF_BASE} = ANY($2))`,
      refsPub, basesPub,
    );

    const porRef = new Map<string, LinhaErp[]>();
    for (const l of linhas) {
      if (!porRef.has(l.ref)) porRef.set(l.ref, []);
      porRef.get(l.ref)!.push(l);
    }
    /**
     * ⚠️ A FICHA ENTRA NA LISTAGEM (corrigido 06/08).
     *
     * `complementos` sempre carregou as fichas, mas aqui elas eram descartadas
     * — só a PDP (`porSlug`) passava a ficha pro `montarPeca`. Consequência na
     * vitrine: **card sem bolinha de cor, sem título comercial e sem os
     * atributos** (tecido, ocasião, modelagem) que os filtros do menu usam.
     * A ficha do CRM é a fonte do conteúdo desde 03/08; metade do site não
     * estava lendo.
     */
    /**
     * As REFs-BASE entram no carregamento MESMO SEM LINHA NO ERP: a foto é
     * gravada sempre na base (`ProductPhotosService.upload`), e a peça
     * publicada pode ser a irmã sufixada. Sem isto, 159 REFs publicadas ficam
     * "sem foto" com a galeria inteira guardada uma REF ao lado.
     */
    const refsComplementos = new Set<string>(refsPub.map((r) => String(r).toUpperCase()));
    for (const ref of porRef.keys()) {
      refsComplementos.add(ref);
      refsComplementos.add(refBaseOf(ref));
    }
    const [{ site, fit, fotos, fichas }, vendas, precoAnterior, precoDeReg] = await Promise.all([
      this.complementos([...refsComplementos]),
      this.vendasPorFamilia(),
      this.precoAnteriorPorCodigo(),
      this.precoDeRegistradoPorCodigo(),
    ]);

    /**
     * JUNTA AS REFs QUE SÃO A MESMA PEÇA (10/08/2026, refeito em 12/08).
     *
     * No catálogo legado a cor virava REF nova: `900887` era o macaquinho
     * preto e `900887B` o mesmo macaquinho bege. A vitrine mostrava os dois
     * lado a lado, e a cliente escolhia entre o que parece ser o mesmo produto
     * repetido.
     *
     * A chave da família é o `grupoRef` quando a retaguarda decidiu, e a
     * **REF-BASE** quando não — antes era a própria REF, e por isso a fusão
     * dependia do sync ter rodado e ter passado nas travas. Medido em 12/08:
     * das 122 famílias publicadas só 76 tinham `grupoRef`, e as outras 46
     * apareciam como 166 cards repetidos.
     *
     * `grupoRefManual` sem grupo é DESAGRUPAMENTO explícito: alguém olhou e
     * disse "esta peça é sozinha". A base não pode reagrupá-la.
     */
    const chaveDaFamilia = (ref: string): string => {
      const cadastro = site.get(ref) as any;
      if (cadastro?.grupoRefManual && !cadastro?.grupoRef) return ref;
      return this.normRef(cadastro?.grupoRef) || refBaseOf(ref);
    };

    const agrupadas = new Map<string, LinhaErp[]>();
    for (const [ref, ls] of porRef) {
      const chave = chaveDaFamilia(ref);
      if (!agrupadas.has(chave)) agrupadas.set(chave, []);
      agrupadas.get(chave)!.push(...ls);
    }

    /**
     * A CAMPANHA DO CAIXA — a régua carregada UMA vez pro catálogo inteiro
     * (config + exceções em memória); cada linha decide pelo próprio texto
     * dentro de `montarPeca`, sem ida ao banco por peça. VISTA DO SITE
     * (`paraSite()`, 26/11/2026): campanha que a matriz não marcou "vale no
     * site" responde desligada aqui e a vitrine mostra o preço cheio — o caixa
     * segue com ela. A trava do carrinho lê a MESMA vista.
     */
    const regraCampanha = (await this.promoCampanha.regra()).paraSite();

    const pecas: any[] = [];
    for (const [ref, todas] of agrupadas) {
      /**
       * A identidade (nome, slug, ficha) vem do cadastro da RAIZ quando ele
       * existe — é a peça "principal". Se a raiz não estiver publicada, usa o
       * cadastro da primeira irmã disponível: melhor a peça aparecer com o
       * nome da irmã do que não aparecer.
       */
      const refsDaFamilia = [...new Set([ref, ...todas.map((l) => l.ref)])];
      const dono =
        site.get(ref) !== undefined
          ? ref
          : (refsDaFamilia.find((r) => site.get(r) !== undefined) ?? ref);

      /**
       * A GALERIA É DA FAMÍLIA. O acervo está gravado na REF-BASE e as cores
       * moram nas irmãs: ler só as fotos do `dono` deixava 1.230 fotos (34% do
       * acervo) apontando pra uma cor que "não existe" na peça — e a bolinha
       * dessa cor sumia do site, porque cor sem foto não vai pra vitrine.
       *
       * As do dono vêm primeiro: `ordem` 0 dele é que tem de ser a capa.
       */
      const fotosDaFamilia = [
        ...(fotos.get(dono) ?? []),
        ...refsDaFamilia.filter((r) => r !== dono).flatMap((r) => fotos.get(r) ?? []),
      ];
      const coresComFoto = new Set(
        fotosDaFamilia.map((f) => String(f.cor || '').trim().toUpperCase()).filter(Boolean),
      );

      /**
       * A IRMÃ SEM CADASTRO ENTRA PELA COR, não pela REF (decisão do dono,
       * 12/08): a cor dela vira bolinha desta peça quando tem FOTO e ESTOQUE.
       * Sem as duas condições ela é acervo morto — cor que abre galeria vazia
       * ou que a cliente escolhe e descobre esgotada no carrinho.
       */
      const linhas = todas.filter(
        (l) =>
          publicada.has(l.ref) ||
          ((l.estoque || 0) > 0 &&
            coresComFoto.has(String(l.cor || '').trim().toUpperCase())),
      );
      if (!linhas.length) continue;

      // A ficha também é da família: a bolinha pode ter sido gravada sob a
      // base enquanto a peça publicada é a irmã (a varredura usa REF-BASE).
      const fichasDaFamilia = refsDaFamilia.flatMap((r) => fichas.get(r) ?? []);

      pecas.push(
        this.montarPeca(
          ref, linhas, site.get(dono), fit.get(dono), fotosDaFamilia,
          this.escolherFicha(fichasDaFamilia, linhas.find((l) => l.marca)?.marca),
          /**
           * A venda é da FAMÍLIA — a cliente lê "esta peça", não "esta cor".
           *
           * Soma sobre as BASES DISTINTAS: as irmãs compartilham a mesma
           * REF-BASE, e somar ref a ref multiplicaria o número pelo tamanho da
           * família (uma peça de 4 cores viraria 4× o que vendeu).
           */
          [...new Set(refsDaFamilia.map(refBaseOf))].reduce(
            (s, base) => s + (vendas.get(base) ?? 0), 0,
          ),
          fichasDaFamilia,
          regraCampanha,
          precoAnterior,
          precoDeReg,
        ),
      );
    }

    /**
     * PEÇA SEM FOTO NUNCA CHEGA À VITRINE (item 39).
     *
     * Card sem imagem é buraco na grade e destrói a confiança na loja inteira.
     * Vale pra listagem; a PDP continua abrindo por link direto (é o que
     * permite conferir a peça antes de publicar).
     */
    const semFoto = pecas.filter((p) => !p.imagens.length);
    // Mesma regra do aviso de REF reciclada: só fala quando a lista MUDA. Era
    // uma linha por montagem — 1.440 por dia dizendo exatamente a mesma coisa.
    const assinaturaSemFoto = semFoto.map((p) => p.ref).sort().join(',');
    if (assinaturaSemFoto !== this.assinaturaSemFoto) {
      this.assinaturaSemFoto = assinaturaSemFoto;
      if (semFoto.length) {
        this.logger.warn(
          `[catalogo] ${semFoto.length} REF(s) publicada(s) sem foto — fora da vitrine: ` +
            semFoto.slice(0, 15).map((p) => p.ref).join(', '),
        );
      }
      /**
       * A FILA DE FOTOGRAFIA, separada de quem nunca foi fotografado (14/09).
       *
       * Estas não são peça esquecida no cadastro: elas TINHAM galeria, e a
       * galeria estava no WordPress que a KingHost apagou em 27/08 (403 na
       * Vercel — ver `common/foto-viva.ts`). Saem da vitrine e do feed porque
       * foto que não abre é buraco no card e item reprovado no Merchant, mas
       * a pendência é outra: existe peça, falta foto nova no R2.
       *
       * Sem esta linha o conserto ficaria CALADO — as 48 desapareceriam da
       * vitrine sem ninguém saber por quê, que é exatamente o vazio silencioso
       * que a regra de ouro proíbe.
       */
      const acervoMorto = semFoto.filter((p) => (p.fotosMortasDescartadas || 0) > 0);
      if (acervoMorto.length) {
        const fotos = acervoMorto.reduce(
          (s: number, p: any) => s + (p.fotosMortasDescartadas || 0), 0,
        );
        this.logger.warn(
          `[catalogo] dessas, ${acervoMorto.length} REF(s) perderam ${fotos} foto(s) no ` +
            `WordPress apagado (403) e precisam de FOTO NOVA no R2: ` +
            acervoMorto.slice(0, 15).map((p) => p.ref).join(', '),
        );
      }
    }
    this.reportarRecicladas();
    this.reportarDuplicadas();
    this.reportarFichasSemMarca();
    return pecas.filter((p) => p.imagens.length > 0);
  }

  /** Assinatura da última lista de "publicada sem foto" reportada. */
  private assinaturaSemFoto = '';

  /** Listagem paginada — o que a página de categoria e a busca consomem. */
  async listar(params: ListarParams) {
    const page = Math.max(1, Number(params.page) || 1);
    const perPage = Math.min(60, Math.max(1, Number(params.perPage) || 24));

    // Cópia: o array do cache é compartilhado entre requisições, e a ordenação
    // abaixo é in-place — ordenar o cache embaralharia a lista de quem estiver
    // lendo ao mesmo tempo.
    let pecas = [...(await this.catalogoDaVitrine({ incluirEsgotado: params.incluirEsgotado }))];
    if (!pecas.length) {
      return { itens: [], total: 0, page, perPage, totalPages: 0, fonte: 'erp', aviso: 'nenhuma REF publicada — rode o sync de conteúdo' };
    }

    /**
     * Aceita UMA categoria ("blusas") ou uma LISTA ("blusas,vestidos").
     *
     * A lista nasceu com o filtro de categoria na barra lateral (10/08): fora
     * da página de categoria — em `/tamanhos/56`, `/novidades`, `/outlet` — a
     * cliente pode marcar mais de um tipo de peça. Sem isto, a tela deixaria
     * ela marcar duas e só a primeira valeria, em silêncio: exatamente o bug
     * do filtro de tamanho de 07/08 (dois botões acesos, um filtro aplicado).
     */
    if (params.categoria) {
      const cats = String(params.categoria)
        .split(',')
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean);
      /**
       * PRINCIPAL **OU** EXTRA (18/08/2026): a peça pode viver em mais de uma
       * vitrine sem sair da sua. Antes daqui, mandar uma blusa pra "Linha
       * Conforto" a tirava de "Blusas" — a categoria era uma só.
       */
      if (cats.length) {
        pecas = pecas.filter((p) => {
          if (cats.includes(this.slugTaxonomia(p.categoria))) return true;
          const extras: string[] = Array.isArray(p.categoriasExtras) ? p.categoriasExtras : [];
          return extras.some((c) => cats.includes(this.slugTaxonomia(c)));
        });
      }
    }
    /**
     * SUBCATEGORIA — o segundo nível da árvore do site ("Blusas" → "Manga
     * curta"). Filtra junto com a categoria, e é o que a página da categoria
     * oferece como recorte fino.
     */
    if (params.subcategoria) {
      const sub = this.slugTaxonomia(params.subcategoria);
      // Igual à categoria: o chip acha quem está nele como EXTRA.
      pecas = pecas.filter((p) => {
        if (this.slugTaxonomia(p.subcategoria) === sub) return true;
        const extras: string[] = Array.isArray(p.subcategoriasExtras) ? p.subcategoriasExtras : [];
        return extras.some((c) => this.slugTaxonomia(c) === sub);
      });
    }
    if (params.soPromocao) pecas = pecas.filter((p) => p.promocao);
    /**
     * NOVIDADES recorta as CORES (12/12/2026): a peça que entrou só pelo
     * off white e o vermelho sai daqui sem o preto e o marinho — a vitrine é
     * um card por cor, e sem o recorte os quatro cards iam pra página. Os
     * filtros de cor e tamanho logo abaixo já enxergam a peça recortada.
     */
    if (params.soNovidade) {
      pecas = pecas.filter((p) => p.lancamento).map((p) => recortarCoresDaNovidade(p));
    }

    // 3) Filtros (em memória: o universo é o publicado, não o catálogo todo)
    const norm = (v: any) => String(v ?? '').trim().toUpperCase();
    if (params.busca) {
      /**
       * A RÉGUA DO TEXTO MORA EM `common/busca-texto.ts` (31/08/2026) — sem
       * acento e tolerante a plural, com spec própria. Era aqui um
       * `toUpperCase` + `includes` que fazia "sutia" não achar "Sutiã" e
       * "regatas" devolver 0 com "regata" devolvendo 37.
       */
      pecas = pecas.filter((p) =>
        casaBusca(
          `${p.nome} ${p.marca} ${p.categoria} ${p.ref} ${p.descricaoCurta ?? ''}`,
          params.busca!,
        ),
      );
    }
    if (params.marca) pecas = pecas.filter((p) => norm(p.marca) === norm(params.marca));
    if (params.cor) pecas = pecas.filter((p) => p.cores.some((c) => norm(c.nome) === norm(params.cor)));
    if (params.tamanho) {
      /**
       * Casa por NÚMERO COBERTO (ver `numerosDaGrade`), não por texto.
       *
       * Quem clica em "46" quer o que veste 46 — inclusive a peça gravada como
       * "46/48", "46 48" ou "46-48". Comparar o rótulo cru deixaria essas 38
       * peças de fora de todo filtro de tamanho.
       */
      const numerosAlvo = this.numerosDaGrade(params.tamanho);
      if (numerosAlvo.length) {
        pecas = pecas.filter((p) =>
          p.tamanhos.some(
            (t) =>
              t.disponivel &&
              this.numerosDaGrade(t.label).some((n) => numerosAlvo.includes(n)),
          ),
        );
      } else {
        // Tamanho fora da grade (link antigo, busca colada): compara texto.
        pecas = pecas.filter((p) =>
          p.tamanhos.some((t) => norm(t.label) === norm(params.tamanho) && t.disponivel),
        );
      }
    }
    if (params.modelagem) pecas = pecas.filter((p) => norm(p.modelagem) === norm(params.modelagem));
    if (params.precoMin != null) pecas = pecas.filter((p) => p.preco >= Number(params.precoMin));
    if (params.precoMax != null) pecas = pecas.filter((p) => p.preco <= Number(params.precoMax));
    if (params.tecido) pecas = pecas.filter((p) => norm(p.tecido) === norm(params.tecido));
    if (params.ocasiao) pecas = pecas.filter((p) => p.ocasioes.some((o: string) => norm(o) === norm(params.ocasiao)));
    if (params.colecao) pecas = pecas.filter((p) => norm(p.colecao) === norm(params.colecao));

    /**
     * ESGOTADO JÁ NÃO CHEGA AQUI (dono, 19/08 — reverte o item 37): o corte é
     * na `catalogoDaVitrine`, num lugar só pra vitrine inteira. O filtro
     * abaixo continua valendo pro caminho do feed (`incluirEsgotado: true`),
     * onde a peça esgotada segue presente com `disponivel: false`.
     */
    if (params.soDisponivel === true) pecas = pecas.filter((p) => p.disponivel);

    // 4) Ordenação (peça sem foto já ficou fora na montagem do catálogo)
    this.ordenarPecas(pecas, params.ordenar);

    /**
     * A CURADORIA DA CATEGORIA (blocos por subcategoria + ordem manual das
     * REFs, logo abaixo) só vale na listagem de UMA categoria, sem busca e nas
     * ordenações EDITORIAIS — 'relevancia' E 'novidades', porque a página de
     * categoria ABRE em 'novidades' (a primeira versão, só com 'relevancia',
     * fez a curadoria "não mudar nada" na tela do dono). Se a cliente pediu
     * "menor preço" ou "nome", a escolha DELA manda — curadoria não atropela
     * filtro funcional.
     */
    const ordensEditoriais: Array<ListarParams['ordenar']> = ['relevancia', 'novidades'];
    const catsDaOrdem =
      params.categoria && !params.busca && (!params.ordenar || ordensEditoriais.includes(params.ordenar))
        ? String(params.categoria).split(',').map((c) => c.trim().toLowerCase()).filter(Boolean)
        : [];
    if (catsDaOrdem.length === 1) {
      /**
       * 4a) BLOCOS POR SUBCATEGORIA (dono, 31/08) — "na Linha Conforto a
       * cliente tem que ver primeiro as blusas e depois os vestidos".
       *
       * Vale só pra categoria que PEDIU (`SiteCategoria.agruparPorSub`), e os
       * blocos saem na `ordem` das subcategorias — a mesma que ordena os
       * chips no topo da página. Régua e porquês em
       * `common/ordem-por-subcategoria.ts`.
       *
       * Fica de fora quando a cliente já escolheu um chip (a grade é de UMA
       * subcategoria, agrupar não teria o que separar) e no caminho do feed
       * (`incluirEsgotado`), onde a peça esgotada tem de continuar por último.
       */
      let subs: string[] = [];
      if (!params.subcategoria && !params.incluirEsgotado) {
        const taxonomia = await this.taxonomia();
        const pai = taxonomia.find((t: any) => this.slugTaxonomia(t.slug) === catsDaOrdem[0]);
        if (pai?.agruparPorSub) {
          subs = taxonomia
            .filter((t: any) => this.slugTaxonomia(t.paiSlug) === catsDaOrdem[0] && t.ativo !== false)
            .sort((a: any, b: any) => (a.ordem ?? 0) - (b.ordem ?? 0))
            .map((t: any) => this.slugTaxonomia(t.slug));
        }
      }

      const manual = await this.colecaoRefs(`ordem-categoria-${catsDaOrdem[0]}`);

      /**
       * 4b) ORDEM MANUAL DA CATEGORIA (dono, 20/08) — a tela
       * `/retaguarda/ordem-vitrine` grava uma `SiteColecao` de slug
       * `ordem-categoria-<categoria>`; as REFs posicionadas ABREM a vitrine na
       * ordem gravada e o resto segue atrás na ordenação normal (sort estável
       * — não embaralha o que o dono não posicionou).
       *
       * ⚠️ O BLOCO GANHA DA POSIÇÃO, e as duas convivem (31/08). A Linha
       * Conforto tinha ordem manual gravada começando por VMS-223 e VLM-222 —
       * os dois vestidos. Com a posição valendo por cima dos blocos, ligar
       * "blusas antes de vestidos" não mudava NADA na página: a curadoria
       * antiga vencia calada, e o dono veria o botão novo sem efeito nenhum —
       * a armadilha do "não mudou nada" que este repositório já pagou caro.
       *
       * Com o bloco como chave primária, a curadoria não se perde: ela passa a
       * ordenar as peças DENTRO da família dela. As blusas posicionadas à mão
       * abrem as blusas, os vestidos posicionados abrem os vestidos.
       */
      const pos = manual.length ? new Map(manual.map((r, i) => [r, i] as const)) : null;
      ordenarGradeDaCategoria(pecas, {
        subs,
        posicaoManual: pos ? (peca: any) => pos.get(this.refKey(peca.ref)) : undefined,
      });
    }

    const total = pecas.length;
    const inicio = (page - 1) * perPage;
    return {
      itens: pecas.slice(inicio, inicio + perPage),
      total,
      page,
      perPage,
      totalPages: Math.ceil(total / perPage),
      fonte: 'erp',
    };
  }

  /**
   * AS CORES DE UMA FAMÍLIA, com o estoque de cada uma — o que a ficha da
   * retaguarda oferece pra marcar em Novidades cor a cor (12/12/2026).
   *
   * Lê o espelho direto (uma consulta), sem passar pelo catálogo montado: a
   * ficha abre na hora mesmo com o cache frio. Entram as REFs da família e as
   * irmãs de mesma REF-BASE sem cadastro próprio (a cor delas vira bolinha
   * desta peça — ver `montarCatalogo`); `foraDaFamilia` tira a vizinha que só
   * PARECE irmã (cadastrada em outro grupo). Erro de banco SOBE.
   */
  async coresDaFamilia(
    refs: string[],
    foraDaFamilia: string[] = [],
  ): Promise<Array<{ cor: string; estoque: number }>> {
    const alvo = [...new Set(refs.map((r) => String(r || '').trim().toUpperCase()).filter(Boolean))];
    if (!alvo.length) return [];
    const bases = [...new Set(alvo.map((r) => refBaseOf(r)))];
    const fora = new Set(foraDaFamilia.map((r) => String(r || '').trim().toUpperCase()));
    const linhas: LinhaErp[] = await this.prisma.$queryRawUnsafe(
      `${this.SQL_VARIACOES}
         AND (UPPER(TRIM(p.ref)) = ANY($1) OR ${LojaCatalogService.SQL_REF_BASE} = ANY($2))`,
      alvo, bases,
    );
    const porCor = new Map<string, number>();
    for (const l of linhas) {
      if (fora.has(String(l.ref || '').trim().toUpperCase())) continue;
      const k = chaveDaCor(l.cor);
      if (!k) continue;
      porCor.set(k, (porCor.get(k) || 0) + Math.max(0, Number(l.estoque) || 0));
    }
    return [...porCor.entries()]
      .sort((a, b) => a[0].localeCompare(b[0], 'pt-BR'))
      .map(([cor, estoque]) => ({ cor, estoque }));
  }

  /**
   * DE-PARA de categorias, pronto pra tela: o que o WooCommerce manda de um
   * lado, os destinos possíveis do outro.
   *
   * `destinos` sai das categorias que JÁ existem no site (peça publicada
   * nelas) somadas às que a retaguarda já escolheu. Não há lista fixa de
   * categorias válidas em lugar nenhum — categoria existe porque tem peça
   * dentro (mesma regra do `SiteCategoria`), então a lista se monta do que é
   * real.
   */
  async listarCategoriasMapa() {
    const [mapa, doCatalogo] = await Promise.all([
      (this.prisma as any).siteCategoriaMapa.findMany({
        orderBy: [{ destino: 'asc' }, { pecas: 'desc' }],
      }),
      (this.prisma as any).siteProduto.findMany({
        where: { categoria: { not: null }, publicado: true },
        select: { categoria: true },
        distinct: ['categoria'],
      }),
    ]);

    const destinos = new Set<string>(
      (doCatalogo as any[]).map((c) => String(c.categoria)).filter(Boolean),
    );
    for (const m of mapa as any[]) if (m.destino) destinos.add(String(m.destino));

    return {
      /** `destino: null` = esperando decisão. `''` = ignorar de propósito. */
      origens: (mapa as any[]).map((m) => ({
        origem: m.origem,
        rotulo: m.origemRotulo || m.origem,
        destino: m.destino,
        pecas: m.pecas,
        vistoEm: m.vistoEm,
      })),
      destinos: [...destinos].sort(),
    };
  }

  async salvarCategoriaMapa(origem: string, destino: string | null, quem: string) {
    const chave = String(origem || '').trim().toLowerCase();
    if (!chave) throw new Error('origem obrigatória');
    // `null` volta a categoria pra "sem decisão"; '' marca "ignorar".
    const valor = destino === null ? null : String(destino).trim().toLowerCase();
    await (this.prisma as any).siteCategoriaMapa.upsert({
      where: { origem: chave },
      update: { destino: valor, atualizadoPor: quem },
      create: { origem: chave, origemRotulo: origem, destino: valor, atualizadoPor: quem },
    });
    // A classificação só muda de fato no próximo sync — a tela avisa isso.
    return { ok: true, origem: chave, destino: valor };
  }

  /**
   * CATÁLOGO INTEIRO PRO FEED DO META — uma ida só, sem paginar.
   *
   * O feed de produtos é o que destrava anúncio DINÂMICO (mostrar pra cliente
   * a peça exata que ela olhou). Pra moda costuma ser a campanha de melhor
   * retorno, e sem catálogo cadastrado ela simplesmente não roda.
   *
   * Por que endpoint próprio em vez de paginar o `/produtos`: aquele teto é de
   * 60 por página de propósito (é tela de cliente). O Meta lê o catálogo
   * inteiro uma vez por dia — vinte requisições em sequência levariam dez
   * segundos e correriam risco de estourar o tempo da função. Aqui o custo é
   * pago uma vez por dia, e devolve só os campos que o feed usa.
   *
   * ⚠️ ESGOTADO ENTRA, e é de propósito. O Meta quer o catálogo COMPLETO com
   * a disponibilidade correta em cada item: peça marcada `out of stock` para
   * de ser anunciada e volta sozinha quando reabastece. Some do feed e o Meta
   * trata como produto morto — quando voltar, recomeça o aprendizado do zero.
   */
  async catalogoParaFeed(): Promise<
    Array<{
      ref: string;
      slug: string;
      nome: string;
      descricao: string | null;
      marca: string | null;
      categoria: string | null;
      subcategoria: string | null;
      preco: number;
      precoPromocional: number | null;
      disponivel: boolean;
      imagens: string[];
      tamanhos: string[];
      cores: string[];
      /**
       * O MESMO detalhe por cor que a vitrine usa (`explodirPorCor`).
       *
       * `listar` já devolve estoque, fotos, preço e grade POR COR — este mapa
       * jogava tudo fora e mandava só o nome. Sem isso o feed do Meta não tem
       * como virar um item por cor: uma peça de 8 cores saía como UM anúncio,
       * rotulado com a primeira cor e com as fotos das outras 7 embaralhadas
       * na galeria.
       */
      coresDetalhe: Array<{
        nome: string;
        estoque: number;
        preco: number;
        fotos: string[];
        tamanhos: string[];
      }>;
      topSemana: boolean;
      /** Slug da coleção PONTUAL que contém a REF ('resort') — carimba o feed. */
      colecaoSlug: string | null;
      lancamento: boolean;
      /**
       * NOVIDADE POR CONTAGEM — os N mais recém-cadastrados (dono, 14/09):
       * *"a regra das novidades é assim: últimos 25 produtos cadastrados"*.
       *
       * ⚠️ NÃO é o mesmo que `lancamento`, que é JANELA DE TEMPO
       * (`NOVIDADE_DIAS`, 60 dias). Os dois coexistem de propósito e a
       * diferença importa: em 14/09 a janela devolvia 25 peças e a contagem de
       * 30 alcançava 100 dias atrás, porque **nada foi cadastrado desde
       * 27/08**. Janela esvazia quando o cadastro para; contagem nunca — e é
       * por isso que quem anuncia usa contagem. `lancamento` continua servindo
       * o badge "novo" da vitrine, que deve sumir quando a peça envelhece.
       */
      novidade: boolean;
      /**
       * A peça está na LINHA CONFORTO — a campanha de loja anuncia só
       * novidade + conforto (dono, 14/09).
       *
       * Olha as QUATRO pontas porque a peça entra na linha por caminhos
       * diferentes: `categoria`/`subcategoria` quando é a classificação
       * primária dela, e `categoriasExtras`/`subcategoriasExtras` quando a
       * curadoria a acrescentou por cima (é o caso da maioria —
       * `blusas-conforto` e `vestidos-conforto` vivem nos extras).
       */
      linhaConforto: boolean;
    }>
  > {
    /**
     * Quantas REFs contam como novidade — as ÚLTIMAS CADASTRADAS no Flow, fora
     * da Linha Conforto. Combinado com o dono (14/09/2026): a vitrine das
     * campanhas de loja é "Linha Conforto + as últimas 30 cadastradas". Env
     * pra tunar sem deploy; o default é a régua combinada.
     */
    const NOVIDADES_QTD = Math.max(1, Number(process.env.NOVIDADES_FEED_QTD ?? 30));
    // REFs curadas da "Mais Top da Semana" — pra carimbar custom_label_1 no feed.
    const topSemanaRefs = new Set(await this.colecaoRefs('mais-top-da-semana'));
    /**
     * COLEÇÕES PONTUAIS (26/08) — REF → slug da coleção que a contém, pro feed
     * carimbar `custom_label_1=colecao-<slug>` e o conjunto do Meta seguir a
     * curadoria sozinho (mesmo desenho do top-semana). Primeira coleção vence
     * quando a REF está em duas. A fixa fica de fora: o carimbo dela é o
     * histórico `top-semana`.
     */
    const colecaoPorRef = new Map<string, string>();
    try {
      const linhas: any[] = await (this.prisma as any).siteColecao.findMany();
      for (const l of linhas) {
        if (this.colecaoInterna(l.slug) || l.slug === this.SLUG_TOP_SEMANA) continue;
        for (const r of (Array.isArray(l.refs) ? l.refs : [])) {
          const k = this.refKey(r);
          if (k && !colecaoPorRef.has(k)) colecaoPorRef.set(k, l.slug);
        }
      }
    } catch {
      /* sem coleções o feed segue sem o carimbo */
    }
    /**
     * `listar` trava `perPage` em 60 (proteção da rota pública de vitrine),
     * então pedir 5.000 numa chamada só devolvia a PRIMEIRA página — o feed
     * do Meta ficava com as 60 peças mais novas e o resto do catálogo nunca
     * era anunciado. Percorre as páginas até o fim; teto de 84 páginas
     * (~5.000 itens) como para-choque. `catalogoPublicado` é cacheado, o
     * custo extra é paginação em memória.
     */
    const PAGINA = 60;
    const MAX_PAGINAS = 84;
    const primeira = await this.listar({ page: 1, perPage: PAGINA, ordenar: 'novidades', incluirEsgotado: true });
    const itens = [...(primeira.itens as any[])];
    const totalPaginas = Math.min(Number(primeira.totalPages) || 1, MAX_PAGINAS);
    for (let pagina = 2; pagina <= totalPaginas; pagina++) {
      const r = await this.listar({ page: pagina, perPage: PAGINA, ordenar: 'novidades', incluirEsgotado: true });
      if (!(r.itens as any[]).length) break;
      itens.push(...(r.itens as any[]));
    }
    /**
     * "conforto" em QUALQUER das quatro pontas de classificação. Casa por
     * substring de propósito: a linha aparece como `linha-conforto` na
     * categoria e como `blusas-conforto` / `vestidos-conforto` nas
     * subcategorias, e amarrar a uma lista fixa de slugs quebraria no dia em
     * que a curadoria criasse `calcas-conforto`.
     */
    const temConforto = (v: unknown) => /conforto/i.test(String(v ?? ''));
    const ehConforto = (p: any) =>
      temConforto(p.categoria) ||
      temConforto(p.subcategoria) ||
      (Array.isArray(p.categoriasExtras) ? p.categoriasExtras : []).some(temConforto) ||
      (Array.isArray(p.subcategoriasExtras) ? p.subcategoriasExtras : []).some(temConforto);

    /* `itens` vem de `listar({ ordenar: 'novidades' })`, já em ordem de
     * cadastro — então o ÍNDICE é a régua da contagem, sem consulta extra. */
    return itens.map((p, indice) => ({
      ref: p.ref,
      slug: p.slug,
      nome: p.nome,
      descricao: p.descricaoCurta || p.descricaoCompleta || null,
      marca: p.marca ?? null,
      categoria: p.categoria ?? null,
      subcategoria: p.subcategoria ?? null,
      /**
       * O Meta compara `sale_price` com `price` pra desenhar o "de/por" no
       * anúncio. Então `price` é o preço CHEIO (`precoDe`) e `sale_price` é o
       * que a cliente paga hoje.
       *
       * Antes o "de" saía do preço do Pix, o que fazia o anúncio prometer
       * 5% em cima do preço normal — desconto que só existia se ela pagasse no
       * Pix, e nunca era a promoção de verdade.
       */
      preco: Number(p.precoDe ?? p.preco) || 0,
      precoPromocional: p.precoDe != null && p.precoDe > p.preco ? Number(p.preco) : null,
      disponivel: Boolean(p.disponivel),
      /**
       * QUANTIDADE EM ESTOQUE — pedida pelo dono em 19/08/2026 pro feed do Meta.
       *
       * O feed carimba as vitrines rotativas ("as 30 de cada categoria") e até
       * aqui o critério era a ORDEM da lista, que é `publicadoEm desc`. Só que
       * `publicadoEm` foi preenchido de trás pra frente no catálogo legado (a
       * data da primeira foto no R2), então peça de 2023 fotografada mês
       * passado subia como lançamento — a reclamação do dono na mesma noite.
       *
       * Estoque não tem esse problema: é dado do Flow, medido, e responde uma
       * pergunta melhor pro anúncio — peça com grade cheia atende mais gente e
       * não frustra quem clica e descobre que o tamanho dela acabou.
       */
      estoqueTotal: Number(p.estoqueTotal) || 0,
      imagens: (p.imagens ?? []).map((i: any) => i.src).filter(Boolean),
      /**
       * COR E TAMANHO SÃO ATRIBUTO, NÃO ESTOQUE (13/09/2026).
       *
       * Filtrar por `disponivel` aqui deixava a peça zerada sair pros dois
       * feeds SEM cor e SEM tamanho — 145 ofertas assim, e o diagnóstico do
       * Google acusando "Cor ausente" e "Tamanho ausente" no mesmo conjunto
       * das esgotadas. A régua (com o incidente inteiro) mora em
       * `common/atributos-do-feed.ts` porque vale igual pro Google e pro Meta.
       */
      tamanhos: tamanhosDoFeed(p.tamanhos, p.tamanhosDaGrade),
      cores: coresDoFeed(
        (p.cores ?? []).map((c: any) => c.nome),
        p.coresDaGrade,
      ),
      // Cru, por cor — quem decide o que vira item é o feed (ver `meta.xml`).
      coresDetalhe: (p.cores ?? []).map((c: any) => ({
        nome: String(c.nome ?? ""),
        estoque: Number(c.estoque) || 0,
        preco: Number(c.preco) || 0,
        fotos: (c.fotos ?? []).map((f: any) => f?.src).filter(Boolean),
        tamanhos: (c.tamanhos ?? []).filter((t: any) => t?.disponivel).map((t: any) => t.label),
      })).filter((c: any) => c.nome),
      topSemana: topSemanaRefs.has(this.refKey(p.ref)),
      colecaoSlug: colecaoPorRef.get(this.refKey(p.ref)) ?? null,
      /**
       * Últimas `NOVIDADES_QTD` cadastradas **menos as da Linha Conforto**
       * (dono, 14/09): *"catálogo novidades são as últimas 25 peças cadastradas
       * exceto as que pertencem à linha conforto"*.
       *
       * 🔑 A exclusão é o que torna os dois conjuntos MUTUAMENTE EXCLUSIVOS, e
       * isso não é detalhe: no filtro de listagem da PMax uma peça só pode
       * pertencer a UM grupo de recursos por campanha. Sem essa regra, peça
       * nova de conforto cairia nos dois e o Google recusaria a configuração
       * por sobreposição.
       */
      // A lista vem em ordem de "entrou em Novidades" — a peça MARCADA na mão
      // (27/11, "chegou hoje" com cadastro antigo) entra no topo e conta aqui.
      novidade: indice < NOVIDADES_QTD && !ehConforto(p),
      linhaConforto: ehConforto(p),
      // ≤30 dias desde a PRIMEIRA VENDA (a mesma flag do badge "novo"). O feed usa
      // pra carimbar Novidade só em peça nova DE VERDADE (senão enche com peça de
      // 60-90 dias pra completar 20 — o "peça velha como nova" que o dono pegou).
      lancamento: Boolean(p.lancamento),
    }));
  }

  // ── COLEÇÕES CURADAS (ex.: "Mais Top da Semana") ───────────────────────────
  // Coleção PARALELA e ORDENADA: uma linha `SiteColecao` por slug, `refs` = array
  // ordenado de REF. Não toca `SiteProduto.categoria` (a peça continua na categoria
  // real dela). A ordem do array É a ordem na vitrine e o carimbo do feed.

  /** Normaliza REF igual ao resto do catálogo (UPPER/TRIM/sem espaço). */
  private refKey(r: any): string {
    return String(r ?? '').trim().toUpperCase().replace(/\s+/g, '');
  }

  /** REFs da coleção, na ordem gravada (normalizadas). */
  async colecaoRefs(slug: string): Promise<string[]> {
    const row = await (this.prisma as any).siteColecao.findUnique({ where: { slug } });
    const arr = Array.isArray(row?.refs) ? row.refs : [];
    return arr.map((r: any) => this.refKey(r)).filter(Boolean);
  }

  /** Grava a lista ORDENADA de REFs da coleção (dedup preservando a ordem; teto 100). */
  async setColecao(slug: string, refs: string[], quem: string, nome?: string) {
    const limpos = Array.from(new Set((refs ?? []).map((r) => this.refKey(r)).filter(Boolean))).slice(0, 100);
    await (this.prisma as any).siteColecao.upsert({
      where: { slug },
      create: { slug, nome: nome ?? null, refs: limpos, atualizadoPor: quem },
      update: { refs: limpos, ...(nome !== undefined ? { nome } : {}), atualizadoPor: quem },
    });
    // Curadoria salva tem que aparecer no site na hora — não depois do ISR.
    this.avisarColecoes(slug);
    return { ok: true, slug, total: limpos.length };
  }

  /** Produtos da coleção, NA ORDEM curada (mesma forma de card da vitrine). Peça que
   *  saiu do catálogo (despublicada/esgotada) simplesmente não aparece. */
  async curadoriaProdutos(slug: string): Promise<{ itens: any[]; total: number }> {
    const refs = await this.colecaoRefs(slug);
    if (!refs.length) return { itens: [], total: 0 };
    const catalogo = await this.catalogoDaVitrine();
    const porRef = new Map<string, any>();
    for (const p of catalogo) {
      const k = this.refKey(p.ref);
      if (k && !porRef.has(k)) porRef.set(k, p);
    }
    const itens = refs.map((r) => porRef.get(r)).filter(Boolean);
    return { itens, total: itens.length };
  }

  // ── COLEÇÕES DO SITE (dono, 26/08) — a tela /retaguarda/colecoes ──────────
  // A "Mais Top da Semana" deixou de ser a única coleção com página e vaga no
  // menu: agora o dono cria coleção PONTUAL ("Coleção Resort" com as peças da
  // JOIN que chegaram na semana), cura a lista e escolhe quem ocupa o menu.
  // O slug `ordem-categoria-<cat>` continua sendo mecanismo interno da tela
  // Ordem da vitrine — nunca aparece como coleção.

  /** A fixa: tem página própria histórica (/mais-top-da-semana) e o selo do feed. */
  private readonly SLUG_TOP_SEMANA = 'mais-top-da-semana';

  /** Coleção interna de mecanismo (ordem manual de categoria) — não é coleção do site. */
  private colecaoInterna(slug: string): boolean {
    return String(slug || '').startsWith('ordem-categoria-');
  }

  /**
   * `noMenu` é tri-estado de propósito: `null` (linha de antes da coluna
   * existir) = o padrão histórico — só a Mais Top da Semana no menu. Assim o
   * deploy não some com o item do menu de ninguém; o interruptor da tela grava
   * true/false e passa a mandar.
   */
  private colecaoNoMenu(row: { slug: string; noMenu?: boolean | null }): boolean {
    return row?.noMenu ?? row?.slug === this.SLUG_TOP_SEMANA;
  }

  /** "resort" → "Resort" (fallback quando a linha não tem nome digitado). */
  private nomeDaColecao(row: { slug: string; nome?: string | null }): string {
    const nome = String(row?.nome || '').trim();
    if (nome) return nome;
    const s = String(row?.slug || '').replace(/[-_]+/g, ' ').trim();
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : String(row?.slug || '');
  }

  /**
   * O slug nasce do nome e é o ENDEREÇO da página (/colecao/<slug>). "Coleção
   * Resort" vira `resort`, não `colecao-resort` — a rota já diz "colecao" e
   * /colecao/colecao-resort é gagueira de URL.
   */
  private slugDeColecao(nome: string): string {
    return String(nome || '')
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .replace(/^colecao-/, '');
  }

  /** Mexeu em coleção → o site atualiza na hora (menu, página, home e vitrine). */
  private avisarColecoes(slug: string) {
    avisarVitrine(
      ['catalogo', 'vitrine', 'vitrines-home', 'colecoes-menu', `curadoria:${slug}`],
      this.logger,
      'colecoes',
    );
  }

  /**
   * A TELA: todas as coleções do site com o retrato de cada uma. `noArTotal`
   * separa "REFs guardadas" de "peças no ar agora" — é o número que explica a
   * coleção que está no menu mas não aparece (tudo esgotou/despublicou).
   */
  async listarColecoes() {
    const [linhas, catalogo] = await Promise.all([
      (this.prisma as any).siteColecao.findMany(),
      this.catalogoDaVitrine(),
    ]);
    const noAr = new Set((catalogo as any[]).map((p) => this.refKey(p.ref)));

    const lista = (linhas as any[])
      .filter((l) => !this.colecaoInterna(l.slug))
      .map((l) => {
        const refs = (Array.isArray(l.refs) ? l.refs : []).map((r: any) => this.refKey(r)).filter(Boolean);
        return {
          slug: l.slug,
          nome: this.nomeDaColecao(l),
          descricao: String(l.descricao || '').trim() || null,
          noMenu: this.colecaoNoMenu(l),
          fixa: l.slug === this.SLUG_TOP_SEMANA,
          refsTotal: refs.length,
          noArTotal: refs.filter((r: string) => noAr.has(r)).length,
          atualizadoEm: l.atualizadoEm ?? null,
          atualizadoPor: l.atualizadoPor || null,
        };
      });

    // A fixa aparece mesmo antes da primeira curadoria salvar a linha dela —
    // a tela nasce com ela, não com uma lista vazia.
    if (!lista.some((c) => c.fixa)) {
      lista.push({
        slug: this.SLUG_TOP_SEMANA,
        nome: 'Mais Top da Semana',
        descricao: null,
        noMenu: true,
        fixa: true,
        refsTotal: 0,
        noArTotal: 0,
        atualizadoEm: null,
        atualizadoPor: null,
      });
    }

    return lista.sort((a, b) =>
      a.fixa ? -1 : b.fixa ? 1 : a.nome.localeCompare(b.nome, 'pt-BR'),
    );
  }

  /** Cria a coleção (slug derivado do nome) já dona de uma vaga no menu. */
  async criarColecao(nome: string, quem: string) {
    const nomeLimpo = String(nome || '').trim();
    if (nomeLimpo.length < 2) throw new BadRequestException('Dê um nome pra coleção');
    const slug = this.slugDeColecao(nomeLimpo);
    if (!slug) throw new BadRequestException('O nome precisa de letras ou números');
    if (this.colecaoInterna(slug)) throw new BadRequestException('Esse nome é reservado do sistema');
    const existe = await (this.prisma as any).siteColecao.findUnique({ where: { slug } });
    if (existe) throw new BadRequestException(`Já existe uma coleção nesse endereço (/colecao/${slug})`);
    // `noMenu: true` de fábrica: coleção pontual existe PRA ocupar o menu — e
    // enquanto estiver sem peça no ar, o menu não a mostra (sem risco de vaga vazia).
    await (this.prisma as any).siteColecao.create({
      data: { slug, nome: nomeLimpo, refs: [], noMenu: true, atualizadoPor: quem },
    });
    this.avisarColecoes(slug);
    return { ok: true, slug };
  }

  /** Nome, subtítulo e a vaga no menu. PATCH parcial: `undefined` = não mexe. */
  async salvarColecaoMeta(
    slug: string,
    body: { nome?: string; descricao?: string | null; noMenu?: boolean },
    quem: string,
  ) {
    const s = String(slug || '').toLowerCase();
    if (this.colecaoInterna(s)) throw new BadRequestException('Coleção interna do sistema');
    const dados: any = { atualizadoPor: quem };
    if (body.nome !== undefined) {
      const n = String(body.nome || '').trim();
      if (n.length < 2) throw new BadRequestException('Dê um nome pra coleção');
      dados.nome = n;
    }
    if (body.descricao !== undefined) dados.descricao = String(body.descricao || '').trim() || null;
    if (body.noMenu !== undefined) dados.noMenu = !!body.noMenu;
    // Upsert, não update: a fixa pode ainda não ter linha (curadoria nunca salva).
    await (this.prisma as any).siteColecao.upsert({
      where: { slug: s },
      create: { slug: s, refs: [], ...dados },
      update: dados,
    });
    this.avisarColecoes(s);
    return { ok: true, slug: s };
  }

  /** Some da tabela E da home junto — vitrine apontando pra coleção apagada é link morto. */
  async excluirColecao(slug: string) {
    const s = String(slug || '').toLowerCase();
    if (s === this.SLUG_TOP_SEMANA) {
      throw new BadRequestException('A "Mais Top da Semana" é fixa — tire do menu ou esvazie a lista');
    }
    if (this.colecaoInterna(s)) throw new BadRequestException('Coleção interna do sistema');
    const apagada = await (this.prisma as any).siteColecao.deleteMany({ where: { slug: s } });
    if (!apagada?.count) throw new NotFoundException('Coleção não encontrada');
    await (this.prisma as any).siteHomeVitrine
      .deleteMany({ where: { tipo: 'colecao', chave: s } })
      .catch(() => undefined);
    this.avisarColecoes(s);
    return { ok: true };
  }

  /**
   * O MENU DO SITE: as coleções marcadas, SÓ com peça no ar — item de menu que
   * abre vitrine vazia gasta a confiança da cliente (mesma regra das
   * categorias). Nunca lança: menu é navegação, falha aqui não derruba layout.
   */
  async colecoesMenu(): Promise<Array<{ slug: string; nome: string; qtd: number }>> {
    try {
      const linhas: any[] = await (this.prisma as any).siteColecao.findMany();
      const doMenu = linhas.filter((l) => !this.colecaoInterna(l.slug) && this.colecaoNoMenu(l));
      if (!doMenu.length) return [];
      const catalogo = await this.catalogoDaVitrine();
      const noAr = new Set((catalogo as any[]).map((p) => this.refKey(p.ref)));
      return doMenu
        .map((l) => {
          const refs = (Array.isArray(l.refs) ? l.refs : []).map((r: any) => this.refKey(r));
          return {
            slug: l.slug,
            nome: this.nomeDaColecao(l),
            qtd: refs.filter((r: string) => noAr.has(r)).length,
          };
        })
        .filter((c) => c.qtd > 0)
        .sort((a, b) =>
          a.slug === this.SLUG_TOP_SEMANA ? -1
          : b.slug === this.SLUG_TOP_SEMANA ? 1
          : a.nome.localeCompare(b.nome, 'pt-BR'),
        );
    } catch (e: any) {
      this.logger.warn(`[colecoes] menu indisponível: ${e?.message || e}`);
      return [];
    }
  }

  /** A página /colecao/<slug>: cabeçalho + peças na ordem curada. `null` = 404. */
  async colecaoPublica(slug: string) {
    const s = String(slug || '').toLowerCase();
    if (!s || this.colecaoInterna(s)) return null;
    const row = await (this.prisma as any).siteColecao.findUnique({ where: { slug: s } });
    if (!row) return null;
    const { itens, total } = await this.curadoriaProdutos(s);
    return {
      slug: s,
      nome: this.nomeDaColecao(row),
      descricao: String(row.descricao || '').trim() || null,
      itens,
      total,
    };
  }

  // ── OS MAIS VENDIDOS NAS LOJAS (dono, 19/08) ───────────────────────────────
  // Coleção AUTOMÁTICA, irmã da curada: em vez de tela de curadoria, o ranking
  // é o caixa das lojas físicas. Zero manutenção — peça que esgota (ou fura a
  // grade) sai sozinha na próxima remontagem, e quem repõe volta a concorrer.

  /**
   * VENDAS POR FAMÍLIA, SÓ LOJA FÍSICA — gêmeo de `vendasPorFamilia` sem a
   * fonte do site/live (`order_items`): "mais vendidos NAS LOJAS" é o caixa
   * da loja, não o pedido do site. Mesmas exclusões de lá (dupla contagem
   * `flowops%`, marcado, treino) — divergir do critério do resto do sistema
   * faria este ranking não bater com nenhuma outra tela. Cache próprio de
   * 10 min, como o gêmeo.
   */
  private cacheVendasLoja: { at: number; mapa: Map<string, number> } | null = null;

  private async vendasLojaPorFamilia(): Promise<Map<string, number>> {
    if (this.cacheVendasLoja && Date.now() - this.cacheVendasLoja.at < this.TTL_VENDAS) {
      return this.cacheVendasLoja.mapa;
    }
    const total = new Map<string, number>();
    try {
      const [historico, pdv] = await Promise.all([
        this.prisma.$queryRawUnsafe<Array<{ ref: string; unidades: number }>>(
          `SELECT UPPER(TRIM(p.ref)) AS ref, COALESCE(SUM(m.quantidade), 0)::int AS unidades
             FROM giga_caixa_mov m
             JOIN wincred_produtos p ON p.codigo = TRIM(m.codigo)
            WHERE COALESCE(m.obs_pedido, '') NOT LIKE 'flowops%'
              AND (m.marcado IS NULL OR TRIM(m.marcado) = '')
            GROUP BY 1`,
        ),
        this.prisma.$queryRawUnsafe<Array<{ ref: string; unidades: number }>>(
          `SELECT UPPER(TRIM(i.ref)) AS ref, COALESCE(SUM(i.qty), 0)::int AS unidades
             FROM pdv_sale_items i
             JOIN pdv_sales s ON s.id = i.sale_id
            WHERE i.ref IS NOT NULL
              AND s.status = 'finalized'
              AND s.is_training = false
              AND (s.payment_method IS NULL OR s.payment_method <> 'MARCADO')
            GROUP BY 1`,
        ),
      ]);
      for (const l of [...historico, ...pdv]) {
        const base = refBaseOf(l.ref);
        if (!base) continue;
        total.set(base, (total.get(base) ?? 0) + (Number(l.unidades) || 0));
      }
      this.cacheVendasLoja = { at: Date.now(), mapa: total };
    } catch (e: any) {
      // Ranking indisponível = vitrine vazia (a página tem estado vazio) — não
      // cacheia o erro, a próxima chamada tenta de novo.
      this.logger.warn(`[catalogo] vendas de loja por família indisponíveis: ${e?.message || e}`);
    }
    return total;
  }

  /**
   * A VITRINE "OS MAIS VENDIDOS NAS LOJAS": top 30 do caixa físico que ainda
   * aguentam a demanda que o selo vai criar. Régua do dono (19/08):
   *
   *   · estoque comprável ≥ 30 peças (`estoqueTotal` já desconta cor oculta);
   *   · NENHUM tamanho zerado — best-seller com grade furada só gera "não tem
   *     meu número", então peça sem a grade cheia espera repor pra entrar.
   *
   * Peça sem grade de tamanho (linha do ERP sem tamanho) fica de fora: não há
   * como provar a grade cheia do que não tem grade.
   */
  async maisVendidosNasLojas(): Promise<{ itens: any[]; total: number }> {
    const MIN_ESTOQUE = 30;
    const TOP = 30;
    const [catalogo, vendas] = await Promise.all([
      this.catalogoDaVitrine(),
      this.vendasLojaPorFamilia(),
    ]);
    const unidades = (p: any) => vendas.get(refBaseOf(this.refKey(p.ref))) ?? 0;
    const itens = catalogo
      .filter(
        (p: any) =>
          (p.estoqueTotal ?? 0) >= MIN_ESTOQUE &&
          (p.tamanhos ?? []).length > 0 &&
          (p.tamanhos as any[]).every((t: any) => t.disponivel) &&
          unidades(p) > 0,
      )
      .sort((a: any, b: any) => unidades(b) - unidades(a))
      .slice(0, TOP)
      .map((p: any) => ({ ...p, vendidasNasLojas: unidades(p) }));
    return { itens, total: itens.length };
  }

  /**
   * RADAR da tela /retaguarda/cores-sem-foto.
   *
   * Duas listas, tiradas do MESMO catálogo montado que o site serve (cache de
   * 60s — mesma verdade da vitrine):
   *   · `semFoto`  — cores NO AR vendendo com foto de irmã + aviso "ainda não
   *     temos foto" (regra da VOGUE, 13/08). É a fila de quem precisa de foto.
   *   · `ocultas`  — cores escondidas à mão (`nao_publicar` na ficha), pra
   *     tela poder desfazer.
   */
  async coresSemFoto() {
    const pecas = await this.catalogoPublicado();
    const linhas: any[] = [];
    for (const p of pecas as any[]) {
      const semFoto = (p.cores ?? []).filter((c: any) => !(c.fotos?.length));
      const ocultas = p.coresOcultas ?? [];
      if (!semFoto.length && !ocultas.length) continue;
      linhas.push({
        ref: p.ref,
        slug: p.slug,
        nome: p.nome,
        marca: p.marca ?? null,
        capa:
          (p.cores ?? []).find((c: any) => c.fotos?.length)?.fotos?.[0]?.src ??
          p.imagens?.[0]?.src ?? null,
        semFoto: semFoto.map((c: any) => ({
          nome: c.nome,
          estoque: c.estoque,
          refDona: c.refDona ?? p.ref,
          marcaDona: c.marcaDona ?? p.marca ?? null,
        })),
        ocultas,
      });
    }
    return {
      pecas: linhas,
      totais: {
        pecasAfetadas: linhas.length,
        coresSemFoto: linhas.reduce((s, l) => s + l.semFoto.length, 0),
        coresOcultas: linhas.reduce((s, l) => s + l.ocultas.length, 0),
      },
    };
  }

  /**
   * Depois que a tela grava na ficha: derruba o cache do backend E avisa a
   * vitrine, e devolve o radar já recalculado. Sem isto o clique "funciona"
   * no banco e a tela/site seguem mostrando o passado por até 1 hora — o
   * clássico "fiz e não mudou".
   */
  async coresSemFotoRecarregar() {
    this.invalidarCache();
    avisarVitrine(['catalogo', 'categorias', 'filtros'], this.logger, 'cores-sem-foto');
    return this.coresSemFoto();
  }

  /** Detalhe da peça — por slug (site) ou pela própria REF. */
  /**
   * ESTOQUE POR LOJA, PRA VITRINE DA FICHA DO GOOGLE (23/08/2026).
   *
   * O que o dono pediu: a peça nova aparecer na vitrine da ficha de cada loja
   * — e só na ficha da loja que REALMENTE tem a peça. É o "inventário local"
   * do Merchant Center, que casa com a ficha pelo código de loja.
   *
   * ── A DIFERENÇA PRO FEED NACIONAL ──
   *
   * `catalogoParaFeed` soma o estoque da rede inteira e devolve UMA linha por
   * peça. Aqui a granularidade é (peça × cor × LOJA): a mesma blusa aparece 6
   * vezes se está em 6 lojas, e não aparece na 7ª. A única mudança na consulta
   * é o `loja` no GROUP BY — o resto é o mesmo `wincred_estoque` que o site já
   * usa pra dizer se a peça está disponível.
   *
   * ── A FOTO NÃO VEM DAQUI, E ISSO É DE PROPÓSITO ──
   *
   * Feed de inventário local não carrega imagem: o Google casa este dado com o
   * feed nacional (`/feed/google.xml`) pelo `id` e usa a foto de lá — que já é
   * a principal da cor. Mandar foto aqui seria duplicar a fonte e arriscar as
   * duas divergirem.
   *
   * ⚠️ O `id` é montado no SITE, não aqui, exatamente como o feed nacional
   * monta (`ref` na cor de maior estoque, `ref-<cor>` nas demais). Se as duas
   * rotas divergirem, o Google não casa e a vitrine local simplesmente não
   * aparece — sem erro nenhum na tela.
   */
  async estoquePorLoja(): Promise<Array<{ loja: string; ref: string; cor: string | null; estoque: number }>> {
    /**
     * SÓ AS PEÇAS QUE ESTÃO NO SITE (corrigido 23/08, com o feed já no ar).
     *
     * A primeira versão devolvia o depósito inteiro: **71.887 linhas, 4 MB,
     * 19.428 REFs** — contra as **735** que o feed nacional publica. Ou seja,
     * 96% do payload era peça que o Google nem conhece, e o site engasgava
     * antes de montar o XML (o cache de dados do Next não guarda resposta
     * desse tamanho).
     *
     * Filtrar aqui é o certo por definição, não só por peso: inventário local
     * de peça que não está no feed nacional o Google descarta — ele casa os
     * dois pelo `id`, e id que não existe do outro lado não vira nada.
     */
    const publicadas = await this.catalogoPublicado().catch(() => [] as any[]);
    const refs = [...new Set(publicadas.map((p: any) => this.normRef(p.ref)).filter(Boolean))];
    if (!refs.length) return [];

    const linhas: Array<{ loja: string; ref: string; cor: string | null; estoque: number }> =
      await this.prisma.$queryRawUnsafe(`
        SELECT
          TRIM(e.loja)                                AS loja,
          UPPER(TRIM(p.ref))                          AS ref,
          NULLIF(TRIM(p.cor), '')                     AS cor,
          SUM(COALESCE(e.estoque, 0))::int            AS estoque
        FROM wincred_produtos p
        JOIN wincred_estoque e ON e.codigo = p.codigo
        WHERE p.ref IS NOT NULL AND TRIM(p.ref) <> ''
          AND TRIM(e.loja) <> ''
          AND UPPER(TRIM(p.ref)) = ANY($1)
          AND UPPER(COALESCE(p."descricaoCompleta", '')) NOT LIKE '%MASCULIN%'
          AND UPPER(COALESCE(p."descricaoCompleta", '')) NOT LIKE '%INFANTIL%'
          AND UPPER(COALESCE(p."nomeGrupo", '')) NOT LIKE '%MASCULIN%'
          AND UPPER(COALESCE(p."nomeGrupo", '')) NOT LIKE '%INFANTIL%'
        GROUP BY TRIM(e.loja), UPPER(TRIM(p.ref)), NULLIF(TRIM(p.cor), '')
        HAVING SUM(COALESCE(e.estoque, 0)) > 0
        ORDER BY 1, 2, 3
      `, refs);
    return linhas ?? [];
  }

  /**
   * ONDE ESTÁ ESTA PEÇA — loja por loja, cor por cor, TAMANHO por tamanho.
   *
   * Nasceu em 23/08/2026 pra página `/lojas/<cidade>/<peça>`: a cliente que
   * busca "vestido plus size perto de mim" cai numa página da PEÇA NAQUELA
   * LOJA, não na página de comprar online.
   *
   * ⚠️ DEVOLVE A REDE INTEIRA, NÃO SÓ UMA LOJA — e isso é decisão do dono
   * (23/08): tamanho que falta na unidade **a loja pede pra outra**. Então a
   * página mostra a grade toda e separa "tem aqui hoje" de "a gente traz",
   * em vez de dizer "indisponível" e perder a venda. Quem recorta por loja é
   * o frontend; o backend entrega tudo numa consulta só.
   *
   * Diferente de `estoquePorLoja()` (que alimenta o feed do Google e agrupa
   * só por cor), aqui o TAMANHO é o dado principal: é ele que decide se a
   * cliente sai de casa.
   */
  async estoqueDaPecaPorLoja(
    ref: string,
  ): Promise<Array<{ loja: string; cor: string | null; tamanho: string | null; estoque: number }>> {
    const alvo = this.normRef(ref);
    if (!alvo) return [];

    const linhas: Array<{ loja: string; cor: string | null; tamanho: string | null; estoque: number }> =
      await this.prisma.$queryRawUnsafe(
        `
        SELECT TRIM(e.loja)                       AS loja,
               NULLIF(TRIM(p.cor), '')            AS cor,
               NULLIF(TRIM(p.tamanho), '')        AS tamanho,
               SUM(COALESCE(e.estoque, 0))::int   AS estoque
          FROM wincred_produtos p
          JOIN wincred_estoque e ON e.codigo = p.codigo
         WHERE UPPER(TRIM(p.ref)) = $1
           AND TRIM(e.loja) <> ''
           AND UPPER(COALESCE(p."descricaoCompleta", '')) NOT LIKE '%MASCULIN%'
           AND UPPER(COALESCE(p."descricaoCompleta", '')) NOT LIKE '%INFANTIL%'
           AND UPPER(COALESCE(p."nomeGrupo", ''))        NOT LIKE '%MASCULIN%'
           AND UPPER(COALESCE(p."nomeGrupo", ''))        NOT LIKE '%INFANTIL%'
         GROUP BY TRIM(e.loja), NULLIF(TRIM(p.cor), ''), NULLIF(TRIM(p.tamanho), '')
        HAVING SUM(COALESCE(e.estoque, 0)) > 0
         ORDER BY 1, 2, 3
      `,
        alvo,
      );
    return linhas ?? [];
  }

  /**
   * O ENDEREÇO ANTIGO DA PEÇA → O ENDEREÇO DE HOJE (23/08/2026).
   *
   * A Search Console mostra **4.156 URLs em 404** no domínio, e boa parte é
   * peça que EXISTE com outro endereço: o site velho servia
   * `/produto/blusa-feminina-plus-size-manga-curta-ref-700651-bege` e este
   * serve `/produto/ref-700651`. Medido em 23/08: a primeira dá 404, a segunda
   * dá 200 — a peça está no ar, só mudou de porta.
   *
   * ⚠️ O comentário do `redirects-legado.ts` ("624 de 641 já respondiam 200",
   * medido em 19/08) ENVELHECEU: os slugs foram regerados pro formato
   * `ref-<CÓDIGO>` depois daquela medição.
   *
   * Aqui a resolução é por DADO, não por regex em cima do texto do slug. O
   * `wcSlug` guarda exatamente o endereço que o WooCommerce usava (gravado
   * pelo `site-sync.service.ts`), então o casamento é exato — nada de tentar
   * adivinhar onde termina o código e começa a cor, que é onde toda heurística
   * quebra (`ref-con-200` contra `ref-700651-bege`).
   *
   * Devolve só o slug: quem redireciona é o site, com 308, pra o Google
   * transferir o histórico em vez de ver duas páginas iguais.
   */
  async slugAtualDoLegado(slugAntigo: string): Promise<string | null> {
    const chave = String(slugAntigo || '').trim().toLowerCase();
    if (!chave || chave.length > 160) return null;

    const achado = await (this.prisma as any).siteProduto
      .findFirst({ where: { wcSlug: chave }, select: { slug: true } })
      .catch(() => null);
    if (achado?.slug && achado.slug !== chave) return achado.slug;

    /**
     * Rede de segurança pro slug antigo que carrega a REF no meio do texto e
     * não está no `wcSlug` (peça importada antes de a coluna existir). Só
     * confirma quando a REF resolve numa peça de verdade — sem invenção.
     *
     * ⚠️ PROCURA NO CATÁLOGO MONTADO, NÃO SÓ NA TABELA (corrigido 23/08 depois
     * de o endpoint responder "sem correspondência" pra `...-ref-700651-bege`
     * enquanto `/produto/ref-700651` respondia 200). Nem toda peça vendável
     * tem linha em `SiteProduto`: a `porSlug` acha várias pelo catálogo
     * publicado — inclusive pela REF-BASE da família — e é esse mesmo conjunto
     * que precisa valer aqui, senão o redirect fica cego justamente pras peças
     * que a vitrine mostra.
     */
    const comRef = chave.match(/(?:^|-)ref-([a-z0-9]+(?:-[a-z0-9]+)?)(?:-|$)/i);
    if (!comRef) return null;

    const catalogo = await this.catalogoPublicado().catch(() => [] as any[]);
    for (const candidata of [comRef[1], comRef[1].split('-')[0]]) {
      const ref = this.normRef(candidata);
      if (!ref) continue;

      const daVitrine = catalogo.find(
        (p: any) => this.normRef(p.ref) === ref || this.normRef(p.ref) === refBaseOf(ref),
      );
      if (daVitrine?.slug && daVitrine.slug !== chave) return daVitrine.slug;

      const p = await (this.prisma as any).siteProduto
        .findUnique({ where: { ref }, select: { slug: true } })
        .catch(() => null);
      if (p?.slug && p.slug !== chave) return p.slug;
    }
    return null;
  }

  async porSlug(slug: string) {
    const chave = String(slug || '').trim();
    if (!chave) return null;

    /**
     * A PDP É O MESMO CARD DA VITRINE (12/08/2026).
     *
     * 🔴 Bug encontrado na revisão: a listagem funde a família e a PDP não —
     * ela montava a peça só com as linhas da PRÓPRIA REF. A cliente clicava
     * num card com quatro bolinhas e abria uma página com duas, sem que nada
     * no site explicasse a diferença. Toda regra nova de agrupamento nascia
     * torta pelo mesmo motivo: eram dois caminhos montando "a peça".
     *
     * Agora a PDP procura no catálogo já montado (cache de 60s, o mesmo TTL da
     * borda) e só cai no caminho REF a REF quando a peça não está na vitrine —
     * que é o que permite conferir por link direto uma peça ainda sem foto.
     *
     * Lê o catálogo CRU (`catalogoPublicado`), não o da vitrine: peça marcada
     * "fora do site" continua abrindo por link direto — é assim que se confere
     * o que foi escondido antes de republicar. Ela só sai das LISTAS.
     */
    const refPedida = this.normRef(chave.replace(/^ref-/i, ''));
    const daVitrine = (await this.catalogoPublicado()).find(
      (p: any) =>
        p.slug === chave ||
        this.normRef(p.ref) === refPedida ||
        this.normRef(p.ref) === refBaseOf(refPedida),
    );
    if (daVitrine) return daVitrine;

    let registro = await (this.prisma as any).siteProduto.findUnique({ where: { slug: chave } });
    if (!registro) {
      const ref = this.normRef(chave.replace(/^ref-/i, ''));
      registro = await (this.prisma as any).siteProduto.findUnique({ where: { ref } });
      if (!registro) {
        // Sem curadoria ainda: deixa abrir pela REF se o ERP tiver a peça —
        // é o que permite testar o site antes do primeiro sync de conteúdo.
        const linhasSoltas: LinhaErp[] = await this.prisma.$queryRawUnsafe(
          `${this.SQL_VARIACOES} AND UPPER(TRIM(p.ref)) = $1`, ref,
        );
        if (!linhasSoltas.length) return null;
        const c = await this.complementos([ref]);
        return this.montarPeca(
          ref, linhasSoltas, null, c.fit.get(ref), c.fotos.get(ref) ?? [],
          this.escolherFicha(c.fichas.get(ref), linhasSoltas.find((l) => l.marca)?.marca),
          0, c.fichas.get(ref) ?? [],
          // Link direto de peça fora da vitrine: a campanha vale igual, senão
          // a mesma peça teria dois preços dependendo de como se chega nela.
          await this.promoCampanha.regra(),
          await this.precoAnteriorPorCodigo(),
          await this.precoDeRegistradoPorCodigo(),
        );
      }
    }

    const linhas: LinhaErp[] = await this.prisma.$queryRawUnsafe(
      `${this.SQL_VARIACOES} AND UPPER(TRIM(p.ref)) = $1`, registro.ref,
    );
    if (!linhas.length) return null;
    const c = await this.complementos([registro.ref]);
    return this.montarPeca(
      registro.ref, linhas, registro, c.fit.get(registro.ref), c.fotos.get(registro.ref) ?? [],
      this.escolherFicha(c.fichas.get(registro.ref), linhas.find((l) => l.marca)?.marca),
      0, c.fichas.get(registro.ref) ?? [],
      await this.promoCampanha.regra(),
      await this.precoAnteriorPorCodigo(),
      await this.precoDeRegistradoPorCodigo(),
    );
  }

  /** Peças da mesma categoria — o "você também pode gostar". */
  async relacionados(slug: string, limite = 8) {
    const peca = await this.porSlug(slug);
    if (!peca) return [];
    const lista = await this.listar({ categoria: peca.categoria ?? undefined, perPage: limite + 1 });
    return lista.itens.filter((p: any) => p.ref !== peca.ref).slice(0, limite);
  }

  /* ── LOOK — "estas peças saem na mesma foto e se vendem juntas" ──────────
   *
   * Dono, 13/08: a Regata 403048 e a Calça Aladdin 406027 são o MESMO look e
   * cada PDP tem que puxar a outra. Fase 1: bloco "Complete o look" na PDP.
   * Fase 2 (quando houver mais fotos de conjunto): botão "Comprar o look".
   *
   * O look guarda REFs cruas; a resolução pro card usa o CATÁLOGO MONTADO
   * (mesma verdade da vitrine, cache de 60s) — nome, preço e foto nunca
   * divergem do que a cliente vê no resto do site. Membro fora da vitrine
   * (despublicado, sem foto) simplesmente não aparece; look que resolver
   * menos de 2 peças não vale um bloco.
   *
   * COR (16/12/2026): a peça pode entrar no look numa cor só — ver
   * `common/look-por-cor.ts`. Aí o card sai com a foto, o preço e o nome
   * DESSA cor, e cor que saiu da vitrine some igual peça que saiu.
   */

  /** O card compacto de um membro do look, resolvido pelo catálogo. */
  private cartaoDoLook(catalogo: any[], ref: string, cor?: string | null): any | null {
    const alvo = this.normRef(ref);
    const c = catalogo.find(
      (p: any) => this.normRef(p.ref) === alvo || this.normRef(p.ref) === refBaseOf(alvo),
    );
    if (!c) return null;
    const vendaveis = (c.cores ?? []).filter((x: any) => x?.nome && x.estoque > 0 && x.fotos?.length);
    const daCor = cor ? vendaveis.find((x: any) => chaveDaCor(x.nome) === chaveDaCor(cor)) : null;
    if (cor && !daCor) return null;
    const preco = daCor?.preco > 0 ? daCor.preco : c.preco;
    return {
      ref: c.ref,
      slug: c.slug,
      nome: c.nome,
      preco,
      precoPix: preco === c.preco ? c.precoPix : Number((preco * 0.95).toFixed(2)),
      imagem: (daCor ? daCor.fotos[0]?.src : c.imagens?.[0]?.src) ?? null,
      disponivel: !!c.disponivel,
      /** A cor do look, com o nome do catálogo. null = qualquer cor. */
      cor: daCor ? String(daCor.nome) : null,
      /**
       * AS CORES VENDÁVEIS DA IRMÃ, com a foto de cada uma (21/08).
       *
       * O look guarda REF crua — ninguém cadastrou "esta calça, nesta cor".
       * Mas o look É a mesma foto: quem leva o kimono ESTAMPA AZUL quer a
       * calça ESTAMPA AZUL. Com esta lista o site casa a cor escolhida com a
       * da irmã e abre a janelinha do "Levar junto" já nela — sem isso a
       * cliente escolhia a cor de novo, no escuro, e podia levar a BEGE
       * junto da AZUL (a foto do card mostrava sempre a primeira cor).
       *
       * Enxuta de propósito (nome + 1 foto): o payload da PDP carrega isto.
       */
      cores: (daCor ? [daCor] : vendaveis)
        .map((x: any) => ({ nome: String(x.nome), imagem: x.fotos[0]?.src ?? null })),
    };
  }

  /**
   * O look de uma peça já montada (chamado só pela PDP). Best-effort de
   * propósito: look quebrado não pode derrubar a página do produto.
   */
  async lookDaPeca(peca: any): Promise<any | null> {
    try {
      const refs = new Set<string>([this.normRef(peca.ref), refBaseOf(this.normRef(peca.ref))]);
      for (const c of peca.cores ?? []) {
        if (c?.refDona) refs.add(this.normRef(c.refDona));
      }
      const membros: any[] = await (this.prisma as any).siteLookPeca.findMany({
        where: { ref: { in: [...refs] } },
        select: { lookId: true },
      });
      if (!membros.length) return null;
      const looks: any[] = await (this.prisma as any).siteLook.findMany({
        where: { id: { in: membros.map((m) => m.lookId) } },
        include: { pecas: true },
        orderBy: { criadoEm: 'desc' },
      });
      if (!looks.length) return null;

      const catalogo = await this.catalogoDaVitrine();
      return montarLookDaPagina<any>(
        looks,
        (m, cartao) => refs.has(this.normRef(m.ref)) || cartao?.ref === peca.ref,
        (m) => this.cartaoDoLook(catalogo, m.ref, m.cor),
      );
    } catch (e: any) {
      this.logger.warn(`[look] falha ao resolver look da peça ${peca?.ref}: ${e?.message || e}`);
      return null;
    }
  }

  /** A tela da retaguarda: todos os looks, com o que resolver do catálogo. */
  async listarLooks() {
    const looks: any[] = await (this.prisma as any).siteLook.findMany({
      include: { pecas: true },
      orderBy: { criadoEm: 'desc' },
    });
    const catalogo = await this.catalogoDaVitrine();
    return looks.map((l) => ({
      id: l.id,
      nome: l.nome,
      criadoPor: l.criadoPor,
      criadoEm: l.criadoEm,
      pecas: (l.pecas as any[]).map((m) => ({
        ref: m.ref,
        cor: m.cor ?? null,
        // null = fora da vitrine agora (sem foto/despublicada) — a tela avisa.
        cartao: this.cartaoDoLook(catalogo, m.ref, m.cor),
        /** As cores que dá pra escolher — as que estão à venda no site agora. */
        coresDisponiveis: (this.cartaoDoLook(catalogo, m.ref)?.cores ?? []).map((c: any) => c.nome),
      })),
    }));
  }

  async criarLook(nome: string, refs: string[], usuario?: string) {
    const limpo = String(nome || '').trim().slice(0, 80);
    if (!limpo) throw new Error('Nome do look é obrigatório');
    const unicas = [...new Set((refs || []).map((r) => this.normRef(r)).filter(Boolean))];
    if (unicas.length < 2) throw new Error('Um look precisa de pelo menos 2 REFs');
    return (this.prisma as any).siteLook.create({
      data: {
        nome: limpo,
        criadoPor: usuario ?? null,
        pecas: { create: unicas.map((ref) => ({ ref })) },
      },
      include: { pecas: true },
    });
  }

  async adicionarPecaAoLook(lookId: string, ref: string) {
    const limpa = this.normRef(ref);
    if (!limpa) throw new Error('REF obrigatória');
    await (this.prisma as any).siteLookPeca.upsert({
      where: { lookId_ref: { lookId, ref: limpa } },
      create: { lookId, ref: limpa },
      update: {},
    });
    return { ok: true };
  }

  /**
   * Em que cor a peça entra no look. Vazio = qualquer cor. A cor é conferida
   * contra o catálogo: cor digitada errada gravaria um look que nunca aparece,
   * sem erro nenhum na tela.
   */
  async definirCorNoLook(lookId: string, ref: string, cor?: string | null) {
    const limpa = this.normRef(ref);
    let gravar: string | null = null;
    if (String(cor ?? '').trim()) {
      const catalogo = await this.catalogoDaVitrine();
      const cartao = this.cartaoDoLook(catalogo, limpa, cor);
      if (!cartao) {
        const tem = (this.cartaoDoLook(catalogo, limpa)?.cores ?? []).map((c: any) => c.nome);
        throw new BadRequestException(
          `A ${limpa} não tem a cor ${String(cor).trim()} à venda no site agora` +
            (tem.length ? ` (tem: ${tem.join(', ')}).` : '.'),
        );
      }
      gravar = cartao.cor;
    }
    const r = await (this.prisma as any).siteLookPeca.updateMany({
      where: { lookId, ref: limpa },
      data: { cor: gravar },
    });
    if (!r.count) throw new NotFoundException('Esta peça não está mais neste look');
    return { ok: true, cor: gravar };
  }

  async removerPecaDoLook(lookId: string, ref: string) {
    await (this.prisma as any).siteLookPeca.deleteMany({
      where: { lookId, ref: this.normRef(ref) },
    });
    return { ok: true };
  }

  async excluirLook(lookId: string) {
    await (this.prisma as any).siteLook.delete({ where: { id: lookId } });
    return { ok: true };
  }

  /**
   * Nome e ordem de cada categoria/subcategoria — o rótulo dos trechos do
   * feed. Tabela pequena e que quase nunca muda; 5 min de cache evita uma ida
   * ao banco por página do scroll infinito.
   */
  private cacheTaxonomia: { at: number; linhas: any[] } | null = null;
  private async taxonomia(): Promise<any[]> {
    if (this.cacheTaxonomia && Date.now() - this.cacheTaxonomia.at < this.TTL_FILTROS) {
      return this.cacheTaxonomia.linhas;
    }
    let linhas: any[] = [];
    try {
      linhas = await (this.prisma as any).siteCategoria.findMany({
        // `agruparPorSub` entra aqui porque `listar` decide o agrupamento da
        // grade com esta mesma tabela — dois caminhos de leitura pra taxonomia
        // seriam dois caches divergindo no primeiro ajuste.
        select: { slug: true, nome: true, paiSlug: true, ordem: true, ativo: true, agruparPorSub: true },
        orderBy: { ordem: 'asc' },
      });
    } catch (e: any) {
      // Sem a tabela configurada o feed continua: cai no nome derivado do slug.
      this.logger.warn(`[catalogo] taxonomia indisponível: ${e?.message || e}`);
    }
    this.cacheTaxonomia = { at: Date.now(), linhas };
    return linhas;
  }

  /** "moda-praia" → "Moda praia". Fallback de quem não tem nome cadastrado. */
  private nomeDoSlug(slug: string): string {
    const s = String(slug || '').replace(/[-_]+/g, ' ').trim();
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : slug;
  }

  /**
   * FEED DE DESCOBERTA DA PDP — o catálogo inteiro em UMA sequência, começando
   * de onde a cliente está (dono, 12/08/2026).
   *
   * A PDP mostrava quatro peças num carrossel e acabava ali: quem gostou da
   * regata tinha que voltar pro menu, achar a categoria e recomeçar. Aqui a
   * página não termina — ela continua na ordem que a cliente já estava
   * seguindo:
   *
   *   1. o resto da SUBCATEGORIA da peça  ("Regatas", se ela abriu uma regata)
   *   2. o resto da CATEGORIA             ("Mais em Blusas")
   *   3. as outras CATEGORIAS na ordem do menu (Vestidos, e assim por diante)
   *   4. o que não tem categoria, por último
   *
   * A ordem é montada NO SERVIDOR, sobre o catálogo já em cache, porque é o
   * único jeito de a página 7 saber o que a página 1 mostrou: paginar cada
   * trecho no cliente repetiria peça na virada de um bloco pro outro.
   *
   * `contexto` em cada item diz de que trecho ela veio — é o que deixa o site
   * escrever "Vestidos" no meio do rolo em vez de emendar tudo em silêncio.
   */
  async descobrir(slug: string, page = 1, perPage = 12) {
    const pagina = Math.max(1, Number(page) || 1);
    const porPagina = Math.min(48, Math.max(1, Number(perPage) || 12));

    const catalogo = await this.catalogoDaVitrine();
    // A peça-semente sai do próprio catálogo (custo zero); só quando ela não
    // está na vitrine — sem foto, por exemplo — é que vale uma consulta.
    const semente =
      catalogo.find((p: any) => p.slug === slug || this.normRef(p.ref) === this.normRef(slug)) ??
      (await this.porSlug(slug));
    if (!semente) return { itens: [], total: 0, page: pagina, perPage: porPagina, totalPages: 0 };

    const catSemente = this.slugTaxonomia(semente.categoria);
    const subSemente = this.slugTaxonomia(semente.subcategoria);

    const taxonomia = await this.taxonomia();
    const rotuloDe = new Map<string, string>();
    const ordemDe = new Map<string, number>();
    for (const c of taxonomia) {
      const s = this.slugTaxonomia(c.slug);
      if (c.nome) rotuloDe.set(s, c.nome);
      ordemDe.set(s, Number(c.ordem) || 0);
    }
    const rotulo = (s: string) => rotuloDe.get(s) || this.nomeDoSlug(s);

    /** Peça por peça em baldes; a peça aberta nunca entra no próprio feed. */
    const daSub: any[] = [];
    const daCategoria: any[] = [];
    const porCategoria = new Map<string, any[]>();
    const semCategoria: any[] = [];

    for (const p of catalogo) {
      if (p.ref === semente.ref) continue;
      const cat = this.slugTaxonomia(p.categoria);
      if (!cat) {
        semCategoria.push(p);
      } else if (cat === catSemente) {
        if (subSemente && this.slugTaxonomia(p.subcategoria) === subSemente) daSub.push(p);
        else daCategoria.push(p);
      } else {
        if (!porCategoria.has(cat)) porCategoria.set(cat, []);
        porCategoria.get(cat)!.push(p);
      }
    }

    // As outras categorias entram na ORDEM DO MENU (a mesma que a cliente vê
    // no topo do site) — empate resolve por quantidade de peça, como no menu.
    const outras = Array.from(porCategoria.entries()).sort(
      (a, b) =>
        (ordemDe.get(a[0]) ?? 999) - (ordemDe.get(b[0]) ?? 999) ||
        b[1].length - a[1].length ||
        a[0].localeCompare(b[0], 'pt-BR'),
    );

    const trechos: Array<{ grupo: string; rotulo: string; tipo: string; pecas: any[] }> = [];
    if (subSemente && daSub.length) {
      trechos.push({
        grupo: `sub:${subSemente}`,
        rotulo: rotulo(subSemente),
        tipo: 'subcategoria',
        pecas: daSub,
      });
    }
    if (daCategoria.length) {
      trechos.push({
        grupo: `cat:${catSemente}`,
        // Com a subcategoria antes, este trecho é o RESTO da categoria — o
        // rótulo tem que dizer isso, senão parece que a lista recomeçou.
        rotulo: trechos.length ? `Mais em ${rotulo(catSemente)}` : rotulo(catSemente),
        tipo: 'categoria',
        pecas: daCategoria,
      });
    }
    for (const [cat, pecas] of outras) {
      trechos.push({ grupo: `cat:${cat}`, rotulo: rotulo(cat), tipo: 'outra-categoria', pecas });
    }
    if (semCategoria.length) {
      trechos.push({ grupo: 'sem-categoria', rotulo: 'Outras peças', tipo: 'outra-categoria', pecas: semCategoria });
    }

    // Cada trecho é ordenado como a vitrine ordena (relevância, esgotado por
    // último) — o que muda é só a ordem ENTRE os trechos.
    for (const t of trechos) this.ordenarPecas((t.pecas = [...t.pecas]));

    /**
     * Só a JANELA pedida vira objeto novo. Materializar a sequência inteira a
     * cada página faria o servidor copiar o catálogo todo umas 60 vezes
     * durante um scroll — o feed é longo justamente por desenho.
     */
    const total = trechos.reduce((n, t) => n + t.pecas.length, 0);
    const inicio = (pagina - 1) * porPagina;
    const fim = inicio + porPagina;
    const itens: any[] = [];
    let cursor = 0;
    for (const t of trechos) {
      const inicioT = cursor;
      cursor += t.pecas.length;
      if (cursor <= inicio) continue;
      if (inicioT >= fim) break;
      const de = Math.max(0, inicio - inicioT);
      const ate = Math.min(t.pecas.length, fim - inicioT);
      for (const p of t.pecas.slice(de, ate)) {
        itens.push({ ...p, contexto: { grupo: t.grupo, rotulo: t.rotulo, tipo: t.tipo } });
      }
    }

    return {
      itens,
      total,
      page: pagina,
      perPage: porPagina,
      totalPages: Math.ceil(total / porPagina),
      semente: {
        ref: semente.ref,
        slug: semente.slug,
        categoria: semente.categoria ?? null,
        subcategoria: semente.subcategoria ?? null,
      },
      fonte: 'erp',
    };
  }

  /**
   * FACETAS geradas do catálogo real — nada de lista fixa no front.
   * Só conta o que está publicado E com estoque (filtro que leva a zero
   * resultado é pior que filtro que não existe).
   */
  async filtros() {
    if (this.cacheFiltros && Date.now() - this.cacheFiltros.at < this.TTL_FILTROS) {
      return { ...this.cacheFiltros.data, cache: true };
    }
    const publicadas: any[] = await (this.prisma as any).siteProduto.findMany({
      where: { publicado: true }, select: { ref: true, nome: true },
    });
    const refs = publicadas.map((p) => p.ref);
    const linhasCruas: LinhaErp[] = refs.length
      ? await this.prisma.$queryRawUnsafe(`${this.SQL_VARIACOES} AND UPPER(TRIM(p.ref)) = ANY($1)`, refs)
      : [];

    /**
     * A BARRA LATERAL LÊ A MESMA PEÇA QUE A VITRINE (07/08).
     *
     * Estas contagens iam nas linhas CRUAS, sem passar pela separação de REF
     * reciclada — então o "de R$ X até Y" do filtro de preço somava o bolero
     * de R$ 59,90 que nem é a peça publicada, e a lista de tamanhos ganhava o
     * 14 e o 16 de um produto que não está no site.
     */
    const nomePorRef = new Map<string, any>(publicadas.map((p) => [String(p.ref).toUpperCase(), p]));
    const agrupadas = new Map<string, LinhaErp[]>();
    for (const l of linhasCruas) {
      if (!agrupadas.has(l.ref)) agrupadas.set(l.ref, []);
      agrupadas.get(l.ref)!.push(l);
    }
    const linhas: LinhaErp[] = Array.from(agrupadas.entries()).flatMap(([ref, ls]) =>
      this.familiaPublicada(ref, ls, nomePorRef.get(String(ref).toUpperCase())),
    );

    const conta = (mapa: Map<string, number>, chave?: string | null) => {
      const k = String(chave || '').trim();
      if (!k) return;
      mapa.set(k, (mapa.get(k) || 0) + 1);
    };
    const categorias = new Map<string, number>();
    const marcas = new Map<string, number>();
    const cores = new Map<string, number>();
    const tamanhos = new Map<string, number>();
    let precoMin = Infinity, precoMax = 0;

    const refsVistas = new Set<string>();
    for (const l of linhas) {
      if ((l.estoque || 0) <= 0) continue;
      conta(cores, l.cor);
      // Só NÚMERO SOLTO no filtro: a peça marcada "46/48" conta pro 46 E pro
      // 48, em vez de criar uma pílula própria que reparte as peças em duas
      // listas e some da busca por número.
      for (const n of this.numerosDaGrade(l.tamanho)) conta(tamanhos, String(n));
      if (!refsVistas.has(l.ref)) {
        refsVistas.add(l.ref);
        conta(marcas, l.marca);
      }
      if (l.preco > 0) {
        precoMin = Math.min(precoMin, l.preco);
        precoMax = Math.max(precoMax, l.preco);
      }
    }

    // Categoria vem do cadastro comercial, não do grupo fiscal do Giga
    const cadastros: any[] = await (this.prisma as any).siteProduto.findMany({
      where: { ref: { in: Array.from(refsVistas) } },
      select: { categoria: true, categoriasExtras: true },
    });
    for (const c of cadastros) {
      conta(categorias, c.categoria);
      // A extra conta igual à principal: senão a pílula da campanha diria
      // "3 peças" numa vitrine que abre com 30.
      for (const extra of (c.categoriasExtras ?? []) as string[]) {
        if (extra && extra !== c.categoria) conta(categorias, extra);
      }
    }

    const fits: any[] = await (this.prisma as any).fitProduct.findMany({
      where: { ref: { in: Array.from(refsVistas) } },
      select: { modelagem: true },
    });
    const modelagens = new Map<string, number>();
    for (const f of fits) conta(modelagens, f.modelagem);

    /**
     * FILTRO DA VITRINE ≠ CATÁLOGO CRU.
     *
     * O ERP carrega décadas de rótulo herdado: "01", "24-29", "46 48",
     * "50/52", "G7"… A barra lateral ficava com ~30 tamanhos e ~30 cores, e
     * lista desse tamanho não é filtro, é ruído — empurra a peça pra baixo da
     * dobra e a cliente desiste antes de ver produto.
     *
     * O corte é por PRESENÇA (quantas variações usam aquele rótulo), não por
     * lista fixa: rótulo novo legítimo aparece sozinho quando a loja passar a
     * usá-lo, sem ninguém mexer no código.
     */
    const paraLista = (
      m: Map<string, number>,
      opcoes: { ordemNumerica?: boolean; minimo?: number; teto?: number } = {},
    ) => {
      const { ordemNumerica = false, minimo = 2, teto = 18 } = opcoes;
      return Array.from(m.entries())
        .filter(([, qtd]) => qtd >= minimo)
        .sort((a, b) => b[1] - a[1])
        .slice(0, teto)
        .map(([valor, qtd]) => ({ valor, qtd }))
        .sort((a, b) => {
          if (!ordemNumerica) return b.qtd - a.qtd;
          // Numérico na ordem da grade; letra (P, M, G, GG) depois dos números.
          const na = parseInt(a.valor.replace(/\D/g, ''), 10);
          const nb = parseInt(b.valor.replace(/\D/g, ''), 10);
          const aNum = Number.isFinite(na);
          const bNum = Number.isFinite(nb);
          if (aNum && bNum) return na - nb;
          if (aNum) return -1;
          if (bNum) return 1;
          return a.valor.localeCompare(b.valor, 'pt-BR');
        });
    };

    const data = {
      categorias: paraLista(categorias),
      marcas: paraLista(marcas),
      cores: paraLista(cores, { minimo: 3, teto: 16 }),
      /**
       * Tamanho não passa mais por corte de frequência: quem tira o ruído
       * agora é a GRADE (`tamanhoDaCasa`), que é lista fechada. Manter o
       * `minimo: 3` junto com ela sumiria com um 60 legítimo só por ele ter
       * poucas peças — e é justamente a numeração maior que tem menos.
       */
      tamanhos: paraLista(tamanhos, { ordemNumerica: true, minimo: 1, teto: 24 }),
      modelagens: paraLista(modelagens),
      preco: {
        min: Number.isFinite(precoMin) ? Math.floor(precoMin) : 0,
        max: Math.ceil(precoMax),
      },
      pecasPublicadas: refsVistas.size,
      cache: false,
    };
    this.cacheFiltros = { at: Date.now(), data };
    return data;
  }

  /**
   * EDITA o cadastro comercial da peça — e o Flow TOMA POSSE dela.
   *
   * A partir daqui `origemConteudo='flow'` e o importador do site antigo
   * nunca mais sobrescreve essa peça (ver SiteSyncService). É assim que a
   * migração acontece produto a produto, sem data de corte.
   */
  async editar(ref: string, dados: any, usuario?: string) {
    const chave = this.normRef(ref);
    if (!chave) throw new Error('ref obrigatória');

    const texto = (v: any, max: number) =>
      v === undefined ? undefined : (String(v ?? '').trim().slice(0, max) || null);

    const data: any = {
      nome: dados.nome !== undefined ? String(dados.nome).trim().slice(0, 160) : undefined,
      descricaoCurta: texto(dados.descricaoCurta, 2000),
      descricaoCompleta: texto(dados.descricaoCompleta, 20000),
      colecao: texto(dados.colecao, 60),
      linha: texto(dados.linha, 60),
      seo: dados.seo !== undefined ? dados.seo : undefined,
      publicado: dados.publicado !== undefined ? !!dados.publicado : undefined,
      destaque: dados.destaque !== undefined ? !!dados.destaque : undefined,
      lancamento: dados.lancamento !== undefined ? !!dados.lancamento : undefined,
      promocao: dados.promocao !== undefined ? !!dados.promocao : undefined,
      origemConteudo: 'flow',
      editadoPor: usuario ?? null,
      editadoEm: new Date(),
    };
    if (dados.slug) {
      data.slug = String(dados.slug).trim().toLowerCase()
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 160);
    }

    const existente = await (this.prisma as any).siteProduto.findUnique({ where: { ref: chave } });
    // Edição da retaguarda aparece na hora: publicar/despublicar uma peça e
    // ela continuar na vitrine por um minuto é o tipo de coisa que faz quem
    // cadastra clicar de novo achando que não salvou.
    this.cacheFiltros = null;
    this.cacheCatalogo = null;

    if (existente) {
      return (this.prisma as any).siteProduto.update({ where: { ref: chave }, data });
    }
    // Peça que nunca passou pelo site antigo: nasce direto no Flow.
    const linhas: LinhaErp[] = await this.prisma.$queryRawUnsafe(
      `${this.SQL_VARIACOES} AND UPPER(TRIM(p.ref)) = $1`, chave,
    );
    if (!linhas.length) throw new Error(`REF ${chave} não existe no ERP`);
    const coresDaRef = Array.from(
      new Set(linhas.map((l) => l.cor).filter(Boolean)),
    ) as string[];
    return (this.prisma as any).siteProduto.create({
      data: {
        ref: chave,
        slug: data.slug || `ref-${chave.toLowerCase()}`,
        publicado: data.publicado ?? false,
        ...data,
        // Depois do spread de propósito: o nome que NASCE aqui já nasce limpo.
        // A descrição do ERP é por VARIAÇÃO ("CAMISA MANGA LONGA POÁ MARROM
        // 46") — gravada crua, virou o título da primeira peça do sistema
        // (13/08). Nome escolhido por gente (data.nome) continua vencendo.
        nome:
          data.nome ||
          limparNomeVitrine(
            linhas[0].descricao,
            chave,
            coresDaRef,
            linhas.find((l) => l.marca)?.marca,
          ) ||
          chave,
      },
    });
  }

  /**
   * VALIDAÇÃO ERP × SITE (exigência do sprint): mostra, com número, tudo que
   * está divergente. É o que responde "o site está fiel ao ERP?".
   */
  async validacao() {
    const [erpAgg] = await this.prisma.$queryRawUnsafe<Array<any>>(`
      SELECT COUNT(DISTINCT UPPER(TRIM(ref)))::int AS refs,
             COUNT(*)::int                          AS skus
        FROM wincred_produtos
       WHERE ref IS NOT NULL AND TRIM(ref) <> ''
    `);

    const [publicadas, comImagem, comFicha, semEstoque] = await Promise.all([
      (this.prisma as any).siteProduto.count({ where: { publicado: true } }),
      (this.prisma as any).siteProduto.count({ where: { publicado: true, imagens: { not: null } } }),
      (this.prisma as any).fitProduct.count(),
      this.prisma.$queryRawUnsafe<Array<{ n: number }>>(`
        SELECT COUNT(*)::int AS n FROM (
          SELECT UPPER(TRIM(p.ref)) AS ref, SUM(COALESCE(e.total,0)) AS est
            FROM wincred_produtos p
            LEFT JOIN (SELECT codigo, SUM(COALESCE(estoque,0)) AS total FROM wincred_estoque ${SQL_SO_QUEM_SEPARA} GROUP BY codigo) e
              ON e.codigo = p.codigo
           WHERE p.ref IS NOT NULL AND TRIM(p.ref) <> ''
           GROUP BY 1 HAVING SUM(COALESCE(e.total,0)) <= 0
        ) x
      `),
    ]);

    // Publicadas que sumiram do ERP (produto descontinuado ainda no ar)
    const orfas: any[] = await this.prisma.$queryRawUnsafe(`
      SELECT s.ref, s.nome
        FROM site_produto s
       WHERE s.publicado = true
         AND NOT EXISTS (
           SELECT 1 FROM wincred_produtos p WHERE UPPER(TRIM(p.ref)) = s.ref
         )
       LIMIT 50
    `);

    // Publicadas sem NENHUM estoque na rede — o site mostra e a cliente não recebe
    const semGrade: any[] = await this.prisma.$queryRawUnsafe(`
      SELECT s.ref, s.nome
        FROM site_produto s
        LEFT JOIN (
          SELECT UPPER(TRIM(p.ref)) AS ref, SUM(COALESCE(e.total,0)) AS est
            FROM wincred_produtos p
            LEFT JOIN (SELECT codigo, SUM(COALESCE(estoque,0)) AS total FROM wincred_estoque ${SQL_SO_QUEM_SEPARA} GROUP BY codigo) e
              ON e.codigo = p.codigo
           GROUP BY 1
        ) k ON k.ref = s.ref
       WHERE s.publicado = true AND COALESCE(k.est, 0) <= 0
       LIMIT 50
    `);

    const ultimoSync = await (this.prisma as any).siteSyncLog.findFirst({
      where: { tipo: 'conteudo' }, orderBy: { iniciadoEm: 'desc' },
    });

    return {
      erp: { refs: erpAgg?.refs ?? 0, skus: erpAgg?.skus ?? 0, refsSemEstoque: semEstoque?.[0]?.n ?? 0 },
      site: {
        publicadas,
        comImagem,
        semImagem: publicadas - comImagem,
        comFichaDeCaimento: comFicha,
        coberturaFicha: publicadas > 0 ? Math.round((comFicha / publicadas) * 100) : 0,
      },
      divergencias: {
        publicadasForaDoErp: { qtd: orfas.length, exemplos: orfas.slice(0, 20) },
        publicadasSemEstoque: { qtd: semGrade.length, exemplos: semGrade.slice(0, 20) },
      },
      ultimoSync: ultimoSync
        ? {
            em: ultimoSync.iniciadoEm, duracaoMs: ultimoSync.duracaoMs, lidos: ultimoSync.lidos,
            criados: ultimoSync.criados, atualizados: ultimoSync.atualizados,
            ignorados: ultimoSync.ignorados, falhas: ultimoSync.falhas, detalhes: ultimoSync.detalhes,
          }
        : null,
    };
  }
}
