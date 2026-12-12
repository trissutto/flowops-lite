import { Prisma } from '@prisma/client';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { avisarVitrine } from '../common/avisar-vitrine';
import { LojaCatalogService } from './loja-catalog.service';
import { refBaseOf } from '../common/ref-base';
import {
  type CarimboDaCor,
  chaveDaCor,
  fichaNovidade,
  fichaNovidadeCores,
  gravarNovidadeCores,
  instante,
  janelaNovidadeDias,
  lerNovidadeCores,
} from '../common/novidade-do-site';

/**
 * CLASSIFICAÇÃO EM LOTE — pôr 773 peças na árvore do site sem enlouquecer.
 *
 * ── O QUE MOTIVOU ──
 *
 * Medição de 10/08/2026 sobre as 797 peças publicadas:
 *   · 773 (96%) sem classificação fina
 *   · 345 (43%) sem categoria NENHUMA — publicadas e fora de todo menu,
 *     achaveis só pela busca. Quase metade da loja invisível pra quem navega.
 *
 * O dono decidiu que a vitrine tem árvore PRÓPRIA — Blusas → Manga curta —
 * e que ele classifica à mão ("esquece Giga"). Uma a uma seriam 773 telas; o trabalho não aconteceria.
 * Aqui a unidade é o LOTE: filtra, marca várias, aplica de uma vez.
 *
 * ── POR QUE O FILTRO IMPORTA MAIS QUE A TELA ──
 *
 * Sem filtro, "classificar 773 peças" é uma lista infinita e desanimadora.
 * Com filtro por nome, vira: buscar "VESTIDO" → marcar todas → VESTIDO LONGO.
 * Dezenas por vez, em minutos. O filtro é o recurso, não enfeite — e o
 * primeiro que o dono pediu foi PUBLICADOS, porque peça não publicada não
 * urge: ela não está na loja.
 */
export interface FiltroClassificacao {
  publicado?: boolean;
  semSubcategoria?: boolean;
  semCategoria?: boolean;
  /** Palavras que a peça PRECISA ter no nome ou na REF. */
  busca?: string;
  /** Palavras que DESCLASSIFICAM a peça — ver `refsPorTexto`. */
  excluir?: string;
  categoria?: string;
  subcategoria?: string;
}

/** Sentinela de "a busca não casou com nada" — ver `montarWhere`. */
const VAZIO = Symbol('sem resultado');

@Injectable()
export class ClassificacaoService {
  private readonly logger = new Logger(ClassificacaoService.name);

  /** Teto do "marcar todas do filtro" e da varredura por texto. */
  private static readonly TETO_SELECAO = 2000;
  /** Pares do `translate()` do Postgres — a busca ignora acento. */
  private static readonly COM_ACENTO = 'áàâãäéèêëíìîïóòôõöúùûüçñ';
  private static readonly SEM_ACENTO = 'aaaaaeeeeiiiiooooouuuucn';

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalogo: LojaCatalogService,
  ) {}

  /**
   * A ÁRVORE DO SITE, pronta pros dois seletores da tela.
   *
   * Categoria (`paiSlug` nulo) e subcategoria (com pai). É a taxonomia da
   * VITRINE — "Blusas" → "Manga curta" —, não o grupo/subgrupo fiscal do Giga
   * ("BLUSA FEMININA"), que o dono mandou esquecer em 10/08/2026.
   */
  async arvore() {
    const linhas: any[] = await (this.prisma as any).siteCategoria.findMany({
      select: { slug: true, nome: true, paiSlug: true, ordem: true, ativo: true },
      orderBy: [{ ordem: 'asc' }, { slug: 'asc' }],
    });
    const bonito = (c: any) => c.nome || this.doSlug(c.slug);
    return {
      categorias: linhas
        .filter((c) => !c.paiSlug)
        .map((c) => ({ slug: c.slug, nome: bonito(c), ativo: c.ativo })),
      subcategorias: linhas
        .filter((c) => c.paiSlug)
        .map((c) => ({ slug: c.slug, nome: bonito(c), pai: c.paiSlug, ativo: c.ativo })),
    };
  }

  /** "manga-curta" → "Manga curta". Categoria sem nome cadastrado não fica feia. */
  private doSlug(slug: string): string {
    const s = String(slug || '').replace(/[-_]+/g, ' ').trim();
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
  }

  /**
   * Cria uma subcategoria dentro de uma categoria — "Manga curta" em "Blusas".
   *
   * Nasce ATIVA e no fim da ordem: quem está classificando quer usá-la já, e
   * arrumar a ordem é decisão de vitrine, feita depois na tela de categorias.
   */
  async criarSubcategoria(input: { pai: string; nome: string; quem: string }) {
    const pai = String(input.pai || '').trim().toLowerCase();
    const nome = String(input.nome || '').trim();
    if (!pai || !nome) return { ok: false, erro: 'Categoria e nome são obrigatórios' };
    const slug = this.slugify(nome);
    if (!slug) return { ok: false, erro: 'Nome inválido' };

    /**
     * TRAVA (13/08): o upsert daqui CAPTURAVA categoria existente. O dono
     * criou a sub "Blusas" dentro de Linha Conforto e a categoria Blusas
     * inteira (248 peças) virou subcategoria — sumiu dos cards e do menu do
     * site na hora. Sub nova não pode reaproveitar slug de categoria de cima;
     * o reparo do acidente é o `criarCategoria`, que promove de volta.
     */
    const existente = await (this.prisma as any).siteCategoria.findUnique({
      where: { slug },
      select: { paiSlug: true },
    });
    if (existente && !existente.paiSlug) {
      return {
        ok: false,
        erro: `"${nome}" já é uma categoria de nível de cima — use outro nome (ex: "${nome} Confort")`,
      };
    }

    const ultima = await (this.prisma as any).siteCategoria.findFirst({
      where: { paiSlug: pai },
      orderBy: { ordem: 'desc' },
      select: { ordem: true },
    });

    await (this.prisma as any).siteCategoria.upsert({
      where: { slug },
      update: { paiSlug: pai, nome, atualizadoPor: input.quem },
      create: {
        slug, nome, paiSlug: pai, ativo: true,
        ordem: (ultima?.ordem ?? 0) + 1,
        atualizadoPor: input.quem,
      },
    });
    return { ok: true, slug, nome, pai };
  }

  /**
   * Cria uma CATEGORIA nova (nível de cima) — "Linha Conforto" pra campanha.
   *
   * Nasce ATIVA e no fim da ordem, igual à subcategoria. Aparecer no menu do
   * site continua dependendo de ter peça publicada dentro — categoria vazia
   * não vira vitrine, e é assim que o resto do sistema já pensa.
   */
  async criarCategoria(input: { nome: string; quem: string }) {
    const nome = String(input.nome || '').trim();
    if (!nome) return { ok: false, erro: 'Nome é obrigatório' };
    const slug = this.slugify(nome);
    if (!slug) return { ok: false, erro: 'Nome inválido' };

    /**
     * Slug que já vive como SUBcategoria: PROMOVE de volta ao nível de cima,
     * em vez de recusar. É o caminho de reparo de quando uma categoria foi
     * capturada por engano (caso Blusas dentro de Linha Conforto, 13/08):
     * digitar o nome dela aqui desfaz a captura na hora, sem SQL nem deploy.
     */
    const existente = await (this.prisma as any).siteCategoria.findUnique({
      where: { slug },
      select: { paiSlug: true },
    });
    if (existente?.paiSlug) {
      await (this.prisma as any).siteCategoria.update({
        where: { slug },
        data: { paiSlug: null, atualizadoPor: input.quem },
      });
      return { ok: true, slug, nome, promovida: true };
    }

    const ultima = await (this.prisma as any).siteCategoria.findFirst({
      where: { paiSlug: null },
      orderBy: { ordem: 'desc' },
      select: { ordem: true },
    });

    await (this.prisma as any).siteCategoria.upsert({
      where: { slug },
      update: { nome, atualizadoPor: input.quem },
      create: {
        slug, nome, paiSlug: null, ativo: true,
        ordem: (ultima?.ordem ?? 0) + 1,
        atualizadoPor: input.quem,
      },
    });
    return { ok: true, slug, nome };
  }

  private slugify(texto: string): string {
    return String(texto || '')
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
      .slice(0, 40);
  }

  /**
   * As peças pra classificar, com os filtros da tela.
   *
   * `publicado` é o primeiro filtro de propósito (pedido do dono): peça fora
   * do ar não está custando venda, então não disputa a fila.
   */
  async listar(params: FiltroClassificacao & { page?: number; perPage?: number }) {
    const page = Math.max(1, Number(params.page) || 1);
    const perPage = Math.min(200, Math.max(10, Number(params.perPage) || 50));

    const where = await this.montarWhere(params);
    if (where === VAZIO) {
      return { total: 0, page, perPage, totalPages: 0, itens: [] };
    }

    const [total, itens] = await Promise.all([
      (this.prisma as any).siteProduto.count({ where }),
      (this.prisma as any).siteProduto.findMany({
        where,
        select: {
          ref: true, nome: true, categoria: true, subcategoria: true,
          publicado: true, imagens: true,
        },
        orderBy: { nome: 'asc' },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
    ]);

    return {
      total,
      page,
      perPage,
      totalPages: Math.ceil(total / perPage),
      itens: (itens as any[]).map((p) => ({
        ref: p.ref,
        nome: p.nome,
        categoria: p.categoria,
        subcategoria: p.subcategoria,
        publicado: p.publicado,
        // Só a capa: a tela mostra miniatura pra reconhecer a peça de relance,
        // e mandar a galeria inteira de 200 peças pesaria a resposta à toa.
        capa: this.primeiraImagem(p.imagens),
      })),
    };
  }

  /**
   * TODAS as REFs do filtro — o "marcar as 138 do filtro" da tela.
   *
   * A página mostra 60 e o filtro tem 138: sem isto, marcar tudo seria marcar,
   * aplicar, virar a página e repetir — três vezes o trabalho, e com o risco
   * de perder a conta de onde parou. Como a listagem é ordenada por nome e a
   * classificação MUDA o filtro (a peça sai de "sem categoria"), paginar à mão
   * durante o mutirão é justamente onde peça passa batida.
   *
   * `TETO` existe pra "marcar todas" nunca virar um clique que classifica o
   * catálogo inteiro por engano. Batendo no teto a tela avisa em vez de fingir
   * que marcou tudo.
   */
  async refs(params: FiltroClassificacao) {
    const where = await this.montarWhere(params);
    if (where === VAZIO) return { refs: [], total: 0, limitado: false };

    const total = await (this.prisma as any).siteProduto.count({ where });
    const linhas = await (this.prisma as any).siteProduto.findMany({
      where,
      select: { ref: true },
      orderBy: { nome: 'asc' },
      take: ClassificacaoService.TETO_SELECAO,
    });
    return {
      refs: (linhas as any[]).map((l) => l.ref),
      total,
      limitado: total > ClassificacaoService.TETO_SELECAO,
    };
  }

  /** Classifica VÁRIAS de uma vez — a operação que faz a tela valer a pena. */
  async classificar(input: {
    refs: string[];
    categoria: string | null;
    subcategoria: string | null;
    /** Só mexe na subcategoria — a categoria de cada peça fica como está. */
    manterCategoria?: boolean;
    quem: string;
  }) {
    const refs = (input.refs || []).map((r) => String(r).trim().toUpperCase()).filter(Boolean);
    if (!refs.length) return { ok: false, erro: 'Nenhuma peça selecionada' };

    /**
     * `manterCategoria` NÃO é preciosismo: a mesma busca ("manga curta") traz
     * blusa, vestido e macacão. Quem quer só carimbar a manga precisa poder
     * fazer isso sem que a categoria de cada peça vire a do lote — senão um
     * clique manda vestido pra Blusas, e o estrago só aparece na vitrine.
     */
    const data: any = {
      subcategoria: input.subcategoria,
      classificadoPor: input.quem,
      classificadoEm: new Date(),
    };
    if (!input.manterCategoria) data.categoria = input.categoria;

    /**
     * As categorias que as peças JÁ ocupam, ANTES da gravação — elas entram
     * nas tags também. Mover peça de Blusas → Vestidos tem que derrubar as
     * DUAS páginas (a antiga ficava servindo o card fantasma pelo TTL
     * inteiro), e o carimbo de subcategoria com `manterCategoria` muda a
     * grade da categoria ATUAL, que até 06/09 não recebia tag nenhuma.
     */
    const linhasAntes: Array<{ categoria: string | null; categoriasExtras: unknown }> =
      await (this.prisma as any).siteProduto.findMany({
        where: { ref: { in: refs } },
        select: { categoria: true, categoriasExtras: true },
      });

    const r = await (this.prisma as any).siteProduto.updateMany({
      where: { ref: { in: refs } },
      data,
    });
    const destino = input.manterCategoria ? '(categoria mantida)' : input.categoria;
    this.logger.log(`[classificacao] ${r.count} peça(s) → ${destino}/${input.subcategoria ?? '-'} por ${input.quem}`);

    /**
     * Sem isto o mutirão parece quebrado: a peça muda no banco, o site continua
     * servindo a página de até 1 hora atrás, e quem classificou conclui que a
     * ferramenta não funcionou — foi exatamente o que aconteceu com os chips de
     * subcategoria de Moda praia em 10/08/2026, com o dado JÁ correto na API.
     *
     * `categorias`/`filtros` derrubam o menu e a lista de subcategorias;
     * `catalogo` e `categoria:<slug>`, a grade da página da categoria.
     */
    const tags = new Set(['categorias', 'filtros', 'catalogo']);
    if (input.categoria) tags.add(`categoria:${input.categoria}`);
    for (const linha of linhasAntes) {
      if (linha.categoria) tags.add(`categoria:${this.normSlug(linha.categoria)}`);
      if (Array.isArray(linha.categoriasExtras)) {
        for (const extra of linha.categoriasExtras) {
          if (typeof extra === 'string' && extra) tags.add(`categoria:${this.normSlug(extra)}`);
        }
      }
    }
    avisarVitrine([...tags], this.logger, 'classificacao');
    // Derrubar o cache do site não adianta se o backend responder do dele: a
    // página revalidaria e receberia a MESMA classificação velha.
    this.catalogo.invalidarCache();

    return { ok: true, atualizadas: r.count };
  }

  /** Slug de taxonomia normalizado — a comparação é sempre por aqui. */
  private normSlug(v?: string | null): string {
    return String(v || '').trim().toLowerCase();
  }

  /**
   * AS REFs QUE SÃO A MESMA PEÇA — a família da REF pedida.
   *
   * No catálogo legado a cor virou REF nova (`900887` preta, `900887B` bege) e
   * a vitrine mostra UM card pra família inteira, montado a partir do cadastro
   * de UMA das irmãs — o `dono` do `montarCatalogo`, que nem sempre é a REF que
   * a pessoa abriu na tela. Gravar categoria só na REF escolhida daria
   * "marquei e não apareceu" toda vez que a dona do card fosse outra.
   *
   * A chave é a MESMA do catálogo (`grupoRef` quando a retaguarda decidiu,
   * REF-BASE quando não, e a própria REF quando alguém desagrupou à mão):
   * critério próprio aqui divergiria da vitrine no primeiro ajuste.
   */
  private async refsDaFamilia(refBusca: string): Promise<string[]> {
    return (await this.familiaDe(refBusca)).refs;
  }

  /**
   * A família E as vizinhas que só PARECEM irmãs (`fora`): mesma REF-BASE,
   * mas cadastradas em outro grupo. Quem lista as CORES da família
   * (`LojaCatalogService.coresDaFamilia`) precisa das duas — a busca por base
   * traria a cor da vizinha junto.
   */
  private async familiaDe(refBusca: string): Promise<{ refs: string[]; fora: string[] }> {
    const exata = String(refBusca || '').trim().toUpperCase();
    if (!exata) return { refs: [], fora: [] };
    const base = refBaseOf(exata);
    const candidatas: any[] = await (this.prisma as any).siteProduto.findMany({
      where: { OR: [{ ref: exata }, { ref: { startsWith: base } }, { grupoRef: base }] },
      select: { ref: true, grupoRef: true, grupoRefManual: true },
    });
    // `startsWith` traz vizinho que só PARECE irmão: a base de `9008871` é ela
    // mesma, não `900887`. Quem confere é a chave, igual ao catálogo.
    const chave = (l: any): string => {
      const ref = String(l.ref || '').toUpperCase();
      if (l.grupoRefManual && !l.grupoRef) return ref;
      return String(l.grupoRef || '').trim().toUpperCase() || refBaseOf(ref);
    };
    const daExata = candidatas.find((l) => String(l.ref).toUpperCase() === exata);
    const alvo = daExata ? chave(daExata) : base;
    return {
      refs: [...new Set(candidatas.filter((l) => chave(l) === alvo).map((l) => String(l.ref)))],
      fora: [...new Set(candidatas.filter((l) => chave(l) !== alvo).map((l) => String(l.ref)))],
    };
  }

  /**
   * AS VITRINES DE UMA PEÇA — o que o painel do Produto Master abre.
   *
   * Devolve LISTA PLANA (categorias e subcategorias marcadas) porque é assim
   * que a tela pensa: uma árvore de checkbox, sem "principal" pra escolher.
   * A principal existe no banco — a PDP precisa de UMA pra breadcrumb e pro
   * "você também pode gostar" — mas ela é DERIVADA na gravação, não
   * perguntada. Perguntar era o desenho anterior, e o dono cortou: "só marco
   * o checkbox de todas as categorias que eu quero".
   *
   * A família inteira é lida junta: peça classificada em lote antes do
   * agrupamento pode ter irmãs divergentes, e a união é o que evita a tela
   * abrir sem marcas e apagar tudo no primeiro Salvar.
   */
  async categoriasDaPeca(refBusca: string) {
    const { refs, fora } = await this.familiaDe(refBusca);
    if (!refs.length) return { ok: false, erro: 'Peça sem cadastro no site' };
    const coresDisponiveis = await this.catalogo.coresDaFamilia(refs, fora);

    const linhas: any[] = await (this.prisma as any).siteProduto.findMany({
      where: { ref: { in: refs } },
      select: {
        ref: true, nome: true, publicado: true,
        categoria: true, subcategoria: true,
        categoriasExtras: true, subcategoriasExtras: true,
        publicadoEm: true, novidadeEm: true, novidadePor: true, novidadeCores: true,
      },
    });
    const exata = String(refBusca || '').trim().toUpperCase();
    const dona =
      linhas.find((l) => String(l.ref).toUpperCase() === exata) ??
      linhas.find((l) => l.categoria) ??
      linhas[0];

    const uniao = (principal: string, extras: string): string[] => [
      ...new Set(
        linhas
          .flatMap((l) => [l[principal], ...((l[extras] ?? []) as string[])])
          .map((c) => this.normSlug(c))
          .filter(Boolean),
      ),
    ];

    return {
      ok: true,
      ref: dona?.ref ?? exata,
      nome: dona?.nome ?? null,
      publicado: linhas.some((l) => l.publicado),
      refs: linhas.map((l) => l.ref),
      categorias: uniao('categoria', 'categoriasExtras'),
      subcategorias: uniao('subcategoria', 'subcategoriasExtras'),
      /** Só pra tela poder mostrar qual é a que manda na PDP. */
      principal: this.normSlug(dona?.categoria) || null,
      /**
       * NOVIDADES (27/11) — o estado do checkbox e o texto ao lado dele. Lê a
       * família pelo carimbo MAIS RECENTE de cada porta: o card do site sai de
       * uma das irmãs, e a mais generosa é a que descreve o que a cliente vê.
       */
      novidade: this.fichaNovidadeDaFamilia(linhas, coresDisponiveis),
    };
  }

  /** Os carimbos POR COR da família — o mais recente de cada cor entre as irmãs. */
  private carimbosDaFamilia(linhas: Array<{ novidadeCores?: unknown }>): Map<string, CarimboDaCor> {
    const out = new Map<string, CarimboDaCor>();
    for (const l of linhas) {
      for (const [cor, c] of lerNovidadeCores(l.novidadeCores)) {
        const atual = out.get(cor);
        if (!atual || c.em > atual.em) out.set(cor, c);
      }
    }
    return out;
  }

  /**
   * A ficha de Novidades de uma família — ver `common/novidade-do-site.ts`.
   *
   * Desde 12/12/2026 a marcação tem DOIS níveis: a peça inteira (`manual`,
   * todas as cores) ou cor a cor (`cores`, com o carimbo de cada uma). `modo`
   * diz qual está valendo; `coresDisponiveis` é o que a tela oferece pra
   * marcar (as cores da família no cadastro, com o estoque da rede).
   */
  private fichaNovidadeDaFamilia(
    linhas: Array<{
      publicadoEm?: unknown; novidadeEm?: unknown; novidadePor?: unknown; novidadeCores?: unknown;
    }>,
    coresDisponiveis: Array<{ cor: string; estoque: number }>,
  ) {
    const base = this.fichaNovidadeDaPecaInteira(linhas);
    const cores = fichaNovidadeCores(gravarNovidadeCores(this.carimbosDaFamilia(linhas)));
    const vivas = cores.filter((c) => c.viva);
    const ateDasCores = vivas.map((c) => c.ate).filter(Boolean).sort().slice(-1)[0] ?? null;
    return {
      ...base,
      noAr: base.noAr || vivas.length > 0,
      motivo: base.motivo ?? (vivas.length ? ('manual' as const) : null),
      ate: base.ate ?? ateDasCores,
      /** 'todas' = a peça inteira marcada; 'cores' = só as cores de `cores`; null = sem marcação viva. */
      modo: base.manual ? ('todas' as const) : vivas.length ? ('cores' as const) : null,
      cores,
      coresDisponiveis,
    };
  }

  private fichaNovidadeDaPecaInteira(
    linhas: Array<{ publicadoEm?: unknown; novidadeEm?: unknown; novidadePor?: unknown }>,
  ) {
    let publicadoEm: number | null = null;
    let novidadeEm: number | null = null;
    let novidadePor: string | null = null;
    for (const l of linhas) {
      const pub = instante(l.publicadoEm as any);
      if (pub != null && (publicadoEm == null || pub > publicadoEm)) publicadoEm = pub;
      const man = instante(l.novidadeEm as any);
      if (man != null && (novidadeEm == null || man > novidadeEm)) {
        novidadeEm = man;
        novidadePor = l.novidadePor ? String(l.novidadePor) : null;
      }
    }
    return fichaNovidade({ publicadoEm, novidadeEm, novidadePor });
  }

  /**
   * GRAVA AS VITRINES DE UMA PEÇA — o "Salvar" do painel de checkbox.
   *
   * Recebe o que foi MARCADO e resolve o resto:
   *
   * 1. **Sub marcada arrasta o pai.** Subcategoria é filtro DENTRO da página
   *    do pai; marcada sozinha, a peça apareceria num chip de um menu que não
   *    a lista.
   * 2. **A principal é derivada, não perguntada** — a que já era continua
   *    sendo (se seguir marcada), senão vale a primeira na ORDEM DO MENU.
   *    Trocar a principal sem motivo mexeria no breadcrumb e no "você também
   *    pode gostar" de uma peça que ninguém pediu pra mudar.
   * 3. **Só slug que existe na árvore entra**: inventado abriria vitrine que
   *    não está no menu.
   *
   * Escreve na família inteira (ver `refsDaFamilia`) e passa pelos MESMOS
   * caches que o lote derruba — sem isso a peça muda no banco e o site segue
   * servindo a versão de até um minuto atrás, e quem classificou conclui que a
   * tela não salvou (foi o que aconteceu em 10/08/2026).
   */
  async salvarCategoriasDaPeca(input: {
    ref: string;
    categorias: string[];
    subcategorias: string[];
    /**
     * NOVIDADES (dono, 27/11): `true` = "esta peça chegou hoje" (entra na
     * vitrine de Novidades mesmo com cadastro antigo), `false` = tira,
     * `undefined` = não mexe. Régua em `common/novidade-do-site.ts`.
     */
    novidade?: boolean;
    /** Com `novidade: true`: re-carimba a data mesmo se a marcação ainda vale. */
    renovarNovidade?: boolean;
    /**
     * NOVIDADE POR COR (dono, 12/12/2026): com `novidade: true`, a lista das
     * cores que sobem ("chegou reposição no off white e vermelho"). Ausente =
     * a peça inteira, como desde 27/11. Lista vazia é recusa — "novidade sem
     * cor nenhuma" não é pedido que a tela saiba fazer.
     */
    novidadeCores?: string[];
    quem: string;
  }) {
    const { refs, fora } = await this.familiaDe(input.ref);
    if (!refs.length) return { ok: false, erro: 'Peça sem cadastro no site' };
    const coresDisponiveis = await this.catalogo.coresDaFamilia(refs, fora);

    const arvore: any[] = await (this.prisma as any).siteCategoria.findMany({
      select: { slug: true, paiSlug: true },
      orderBy: [{ ordem: 'asc' }, { slug: 'asc' }],
    });
    const deCima = arvore.filter((c) => !c.paiSlug).map((c) => this.normSlug(c.slug));
    const paiDaSub = new Map<string, string>(
      arvore
        .filter((c) => c.paiSlug)
        .map((c) => [this.normSlug(c.slug), this.normSlug(c.paiSlug)]),
    );

    const pedidasSub = new Set(
      (input.subcategorias || []).map((s) => this.normSlug(s)).filter((s) => paiDaSub.has(s)),
    );
    const pedidasCat = new Set(
      (input.categorias || []).map((c) => this.normSlug(c)).filter((c) => deCima.includes(c)),
    );
    for (const s of pedidasSub) pedidasCat.add(paiDaSub.get(s) as string);

    // Na ORDEM DO MENU, não na ordem em que a tela mandou: é ela que decide a
    // principal, e a mesma marcação tem que dar sempre o mesmo resultado.
    const categorias = deCima.filter((c) => pedidasCat.has(c));
    const subcategorias = arvore
      .filter((c) => c.paiSlug && pedidasSub.has(this.normSlug(c.slug)))
      .map((c) => this.normSlug(c.slug));

    const atualLinha = await (this.prisma as any).siteProduto.findFirst({
      where: { ref: { in: refs }, categoria: { not: null } },
      select: { categoria: true },
    });
    const atual = this.normSlug(atualLinha?.categoria);
    const categoria = (atual && categorias.includes(atual) ? atual : categorias[0]) ?? null;
    const categoriasExtras = categorias.filter((c) => c !== categoria);

    const subcategoria = subcategorias.find((s) => paiDaSub.get(s) === categoria) ?? null;
    const subcategoriasExtras = subcategorias.filter((s) => s !== subcategoria);

    // As vitrines que a peça está DEIXANDO também precisam de tag — ver o
    // comentário homônimo em `classificar()`.
    const linhasAntes: Array<{
      categoria: string | null;
      categoriasExtras: unknown;
      novidadeEm: Date | null;
      novidadeCores: unknown;
    }> = await (this.prisma as any).siteProduto.findMany({
      where: { ref: { in: refs } },
      select: { categoria: true, categoriasExtras: true, novidadeEm: true, novidadeCores: true },
    });

    /**
     * A MARCAÇÃO DE NOVIDADES — só quando a tela mandou o campo.
     *
     * `true` com marcação ainda VIVA mantém a data (o Salvar das vitrines não
     * pode renovar a novidade por tabela — senão toda edição de categoria
     * empurraria a peça de volta pro topo, calada); viva nas irmãs com datas
     * diferentes vira a mais recente, pra família andar junta. `true` sem
     * marcação (ou vencida), ou com `renovarNovidade`, carimba AGORA.
     * `false` apaga — e a peça volta a depender só da idade.
     *
     * POR COR (12/12/2026): com `novidadeCores`, o carimbo vai pra cada cor
     * pedida e a marcação da peça inteira é APAGADA — se ela ficasse, todas as
     * cores continuariam na página e a escolha não mudaria nada. A regra da
     * data é a mesma, cor a cor: a que já estava marcada e viva mantém a data,
     * a nova (ou vencida, ou com `renovarNovidade`) carimba AGORA, e a que
     * saiu da lista perde o carimbo. Voltar pra "todas as cores" apaga os
     * carimbos por cor — os dois níveis nunca ficam vivos juntos.
     */
    const dataNovidade: {
      novidadeEm?: Date | null;
      novidadePor?: string | null;
      novidadeCores?: unknown;
    } = {};
    let novidadeMudou = false;
    let coresGravadas: string[] | null = null;
    if (input.novidade !== undefined) {
      const agora = Date.now();
      const janela = janelaNovidadeDias() * 24 * 60 * 60 * 1000;
      let viva: number | null = null;
      for (const l of linhasAntes) {
        const t = instante(l.novidadeEm);
        if (t != null && agora - t <= janela && (viva == null || t > viva)) viva = t;
      }
      const carimbosAntes = this.carimbosDaFamilia(linhasAntes);
      const temCarimboDeCor = linhasAntes.some((l) => l.novidadeCores != null);
      const pedidas = Array.isArray(input.novidadeCores)
        ? [...new Set(input.novidadeCores.map((c) => chaveDaCor(c)).filter(Boolean))]
        : null;

      if (!input.novidade) {
        if (viva != null || linhasAntes.some((l) => l.novidadeEm != null)) {
          dataNovidade.novidadeEm = null;
          dataNovidade.novidadePor = null;
          novidadeMudou = true;
        }
        if (temCarimboDeCor) {
          dataNovidade.novidadeCores = Prisma.DbNull;
          novidadeMudou = true;
        }
      } else if (pedidas) {
        // Nada foi gravado ainda: recusar aqui não deixa a peça pela metade.
        if (!pedidas.length) {
          return {
            ok: false,
            erro: 'Escolha pelo menos uma cor pra subir em Novidades — ou volte pra "Todas as cores".',
          };
        }
        const conhecidas = new Set([...coresDisponiveis.map((c) => c.cor), ...carimbosAntes.keys()]);
        const estranhas = pedidas.filter((c) => !conhecidas.has(c));
        if (estranhas.length) {
          return {
            ok: false,
            erro: `Esta peça não tem a cor ${estranhas.join(', ')} no cadastro. Recarregue a ficha e marque de novo.`,
          };
        }
        const novo = new Map<string, CarimboDaCor>();
        for (const cor of pedidas) {
          const antes = carimbosAntes.get(cor);
          const aindaVale = antes != null && agora - antes.em <= janela;
          novo.set(cor, aindaVale && !input.renovarNovidade ? antes : { em: agora, por: input.quem });
        }
        dataNovidade.novidadeCores = gravarNovidadeCores(novo);
        dataNovidade.novidadeEm = null;
        dataNovidade.novidadePor = null;
        coresGravadas = [...novo.keys()];
        novidadeMudou = true;
      } else {
        if (viva == null || input.renovarNovidade) {
          dataNovidade.novidadeEm = new Date(agora);
          dataNovidade.novidadePor = input.quem;
          novidadeMudou = true;
        } else if (linhasAntes.some((l) => instante(l.novidadeEm) !== viva)) {
          dataNovidade.novidadeEm = new Date(viva);
        }
        if (temCarimboDeCor) {
          dataNovidade.novidadeCores = Prisma.DbNull;
          novidadeMudou = true;
        }
      }
    }

    const r = await (this.prisma as any).siteProduto.updateMany({
      where: { ref: { in: refs } },
      data: {
        categoria,
        subcategoria,
        categoriasExtras,
        subcategoriasExtras,
        classificadoPor: input.quem,
        classificadoEm: new Date(),
        ...dataNovidade,
      },
    });
    this.logger.log(
      `[classificacao] peça ${input.ref} (${r.count} REF) → ` +
        `[${categorias.join(', ') || '-'}] / [${subcategorias.join(', ') || '-'}] ` +
        `principal=${categoria ?? '-'}` +
        (novidadeMudou
          ? coresGravadas
            ? ` novidade=só as cores [${coresGravadas.join(', ')}]`
            : ` novidade=${dataNovidade.novidadeEm ? dataNovidade.novidadeEm.toISOString() : 'tirada'}`
          : '') +
        ` por ${input.quem}`,
    );

    // Muda a página de CADA vitrine marcada — e de cada uma que a peça deixou.
    const tags = new Set(['categorias', 'filtros', 'catalogo']);
    // Novidades vive em /novidades e no carrossel da home — as duas páginas
    // leem com as tags genéricas da vitrine, não com `categoria:<slug>`.
    if (novidadeMudou) {
      tags.add('vitrine');
      tags.add('vitrines-home');
    }
    for (const slug of categorias) tags.add(`categoria:${slug}`);
    for (const linha of linhasAntes) {
      if (linha.categoria) tags.add(`categoria:${this.normSlug(linha.categoria)}`);
      if (Array.isArray(linha.categoriasExtras)) {
        for (const extra of linha.categoriasExtras) {
          if (typeof extra === 'string' && extra) tags.add(`categoria:${this.normSlug(extra)}`);
        }
      }
    }
    avisarVitrine([...tags], this.logger, 'classificacao');
    this.catalogo.invalidarCache();

    const depois: any[] = await (this.prisma as any).siteProduto.findMany({
      where: { ref: { in: refs } },
      select: { publicadoEm: true, novidadeEm: true, novidadePor: true, novidadeCores: true },
    });

    return {
      ok: true,
      refs,
      atualizadas: r.count,
      categorias,
      subcategorias,
      principal: categoria,
      // Relido do banco — a tela redesenha o checkbox e o "sai sozinha em"
      // com o que FOI gravado, não com o que ela achou que mandou.
      novidade: this.fichaNovidadeDaFamilia(depois, coresDisponiveis),
    };
  }

  /**
   * O `where` do Prisma a partir dos filtros da tela.
   *
   * Devolve `VAZIO` quando a busca não casou com nada — assim quem chama
   * responde lista vazia em vez de rodar um `IN ()` que o Prisma recusa.
   */
  private async montarWhere(params: FiltroClassificacao): Promise<any> {
    const where: any = {};
    if (params.publicado !== undefined) where.publicado = params.publicado;
    if (params.semSubcategoria) where.subcategoria = null;
    if (params.semCategoria) where.categoria = null;
    /**
     * Filtrar por categoria/subcategoria acha a peça que está lá como EXTRA
     * também — senão a tela de lote diria "Linha Conforto tem 27" enquanto o
     * site mostra 60, e quem confere concluiria que a vitrine está errada.
     *
     * `AND` de dois `OR` porque o Prisma só aceita UM `OR` no mesmo nível e os
     * dois filtros podem vir na mesma busca.
     */
    const recortes: any[] = [];
    if (params.categoria) {
      recortes.push({
        OR: [
          { categoria: params.categoria },
          { categoriasExtras: { has: params.categoria } },
        ],
      });
    }
    if (params.subcategoria) {
      recortes.push({
        OR: [
          { subcategoria: params.subcategoria },
          { subcategoriasExtras: { has: params.subcategoria } },
        ],
      });
    }
    if (recortes.length) where.AND = recortes;

    const porTexto = await this.refsPorTexto(params.busca, params.excluir);
    if (porTexto) {
      if (!porTexto.length) return VAZIO;
      where.ref = { in: porTexto };
    }
    return where;
  }

  /**
   * BUSCA POR TEXTO — sem acento, por palavra, e com termos NEGATIVOS.
   *
   * ── por que não dava pra usar o `contains` do Prisma ──
   *
   * 1. ACENTO. O `contains ... insensitive` do Prisma vira `ILIKE`, que ignora
   *    caixa mas NÃO ignora acento. Quem digita "saida" não achava "Saída de
   *    Praia" e concluía que a peça não existe (ela existe: são 3, publicadas).
   *    Idem "maio" x "Maiô". `translate()` é função nativa do Postgres — não
   *    depende da extensão `unaccent`, que pode não estar instalada.
   *
   * 2. ORDEM DAS PALAVRAS. `contains` compara a frase inteira: "curta manga"
   *    não achava "Manga Curta". Aqui cada palavra é uma condição.
   *
   * 3. TERMO NEGATIVO. "Manga 3/4" existe em blusa, vestido E macacão; e
   *    "Conjunto Blusa Manga Curta + Calça" não é blusa (decisão do dono,
   *    10/08/2026). Sem poder EXCLUIR palavra, todo filtro de manga viria
   *    contaminado e a seleção em bloco perderia a graça.
   *
   * A varredura é sequencial, mas a tabela é o catálogo do site (~3 mil
   * linhas) e a tela é de retaguarda, usada por uma pessoa por vez.
   */
  private async refsPorTexto(busca?: string, excluir?: string): Promise<string[] | null> {
    const positivos = this.termos(busca);
    const negativos = this.termos(excluir);
    if (!positivos.length && !negativos.length) return null;

    // Constantes minhas, não entrada do usuário — os TERMOS vão parametrizados.
    const alvo = `translate(lower(nome || ' ' || ref), '${ClassificacaoService.COM_ACENTO}', '${ClassificacaoService.SEM_ACENTO}')`;
    const cond: string[] = [];
    const valores: string[] = [];
    for (const t of positivos) {
      valores.push(`%${t}%`);
      cond.push(`${alvo} LIKE $${valores.length}`);
    }
    for (const t of negativos) {
      valores.push(`%${t}%`);
      cond.push(`${alvo} NOT LIKE $${valores.length}`);
    }

    const linhas: Array<{ ref: string }> = await (this.prisma as any).$queryRawUnsafe(
      `SELECT ref FROM site_produto WHERE ${cond.join(' AND ')} LIMIT ${ClassificacaoService.TETO_SELECAO}`,
      ...valores,
    );
    return linhas.map((l) => l.ref);
  }

  /**
   * "Manga Curta, conjunto" → ["manga", "curta", "conjunto"].
   *
   * `%` e `_` são curinga do LIKE: escapados, senão quem digitasse "50%" viria
   * com o catálogo inteiro sem entender por quê.
   */
  private termos(v?: string): string[] {
    return this.semAcento(v || '')
      .split(/[,;\s]+/)
      .map((t) => t.trim().replace(/([%_\\])/g, '\\$1'))
      .filter((t) => t.length >= 2);
  }

  private semAcento(v: string): string {
    return String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  }

  /** Quanto falta — o número que diz se o mutirão está andando. */
  async progresso() {
    const [publicadas, semCategoria, semSubcategoria] = await Promise.all([
      (this.prisma as any).siteProduto.count({ where: { publicado: true } }),
      (this.prisma as any).siteProduto.count({ where: { publicado: true, categoria: null } }),
      (this.prisma as any).siteProduto.count({ where: { publicado: true, subcategoria: null } }),
    ]);
    return {
      publicadas,
      semCategoria,
      semSubcategoria,
      comCategoria: publicadas - semCategoria,
    };
  }

  private primeiraImagem(imagens: any): string | null {
    try {
      const arr = typeof imagens === 'string' ? JSON.parse(imagens) : imagens;
      if (!Array.isArray(arr) || !arr.length) return null;
      return String(arr[0]?.src || '') || null;
    } catch {
      return null;
    }
  }
}
