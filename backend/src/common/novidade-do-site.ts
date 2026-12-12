/**
 * NOVIDADE DO SITE — quem está em "Novidades" e em que ordem (27/11/2026).
 *
 * ── DUAS PORTAS, UMA JANELA ──
 *
 * Desde 13/08 "Novidades" é IDADE, não etiqueta: a peça entra quando é
 * publicada (`publicadoEm` — na prática a 1ª venda da família) e sai sozinha
 * depois de `NOVIDADE_DIAS` (60). Foi a cura da tag "Novidade" herdada do
 * WooCommerce, que nunca expirava e enchia a vitrine de peça velha.
 *
 * Em 27/11 o dono pediu a porta que faltava: *"colocar as peças que forem
 * novas (mesmo que o cadastro seja antigo) ali nas novidades do site"*. A
 * peça que acabou de chegar na arara mas tem cadastro de 2024 — REF
 * reciclada, cor nova numa família velha, `publicadoEm` carimbado pela 1ª
 * venda de uma irmã — nunca entrava, porque pra régua automática ela é velha.
 *
 * A marcação na mão (`SiteProduto.novidadeEm`, gravada pela ficha do produto
 * na retaguarda) é o SEGUNDO jeito de entrar, não um privilégio: ela diz
 * "esta peça chegou HOJE". A partir daí vale a MESMA janela — a peça sai
 * sozinha depois de `NOVIDADE_DIAS`, igual à que entrou por idade. É isso que
 * impede a vitrine de virar a tag eterna de novo: quem quiser a peça de volta
 * marca de novo, e a ficha diz até quando ela fica.
 *
 * ── A ORDEM ──
 *
 * "Novidades" ordena pelo instante em que a peça ENTROU na vitrine — o mais
 * recente entre `publicadoEm` e `novidadeEm`. Marcada hoje = chegou hoje = no
 * topo, na frente da que foi publicada ontem. Sem isso a marcação na mão
 * entraria pelo FIM da lista, e a página de 50 peças a cortaria calada.
 *
 * Régua PURA: vitrine, carrossel da home, feed, badge "novo" e a ficha da
 * retaguarda leem o MESMO resultado. Mudou a regra, muda aqui.
 */

export const NOVIDADE_DIAS_PADRAO = 60;
const DIA_MS = 24 * 60 * 60 * 1000;

/**
 * A janela, em dias, a partir do ambiente (`NOVIDADE_DIAS`, dono 16/08: 60).
 * Valor torto (vazio, texto, zero, negativo) cai no padrão — o antigo
 * `Math.max(1, Number(env ?? 60))` fazia `NOVIDADE_DIAS=` (vazio) virar
 * janela de 1 dia e `abc` virar NaN, que esvaziava a vitrine sem erro.
 */
export function janelaNovidadeDias(env: string | undefined = process.env.NOVIDADE_DIAS): number {
  const n = Number(env);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : NOVIDADE_DIAS_PADRAO;
}

export type Instante = Date | string | number | null | undefined;

export interface EntradaNovidade {
  /** Quando entrou no ar (1ª publicação / 1ª venda) — a porta AUTOMÁTICA. */
  publicadoEm?: Instante;
  /** Quando a retaguarda marcou "é novidade" — a porta MANUAL. */
  novidadeEm?: Instante;
  /**
   * O carimbo mais recente entre as CORES marcadas na mão (12/12/2026) — só
   * entra na ORDEM (`chaveOrdemNovidade`). Quem decide se a peça está em
   * Novidades com as cores é `decidirNovidadeDaPeca`.
   */
  novidadeCorEm?: Instante;
}

export type MotivoNovidade = 'manual' | 'idade';

export interface DecisaoNovidade {
  /** Está em Novidades AGORA — é o `lancamento` da vitrine e o badge "novo". */
  lancamento: boolean;
  /** Pela porta manual, pela idade, ou fora (`null`). As duas = a mais recente. */
  motivo: MotivoNovidade | null;
  /** Quando ENTROU (epoch ms) — a chave da ordenação. `null` = nunca entrou. */
  entrouEm: number | null;
  /** Até quando fica (epoch ms). `null` quando está fora. */
  ate: number | null;
}

/** Date, ISO ou epoch → epoch ms; vazio ou inválido → null (nunca NaN). */
export function instante(v: Instante): number | null {
  if (v == null || v === '') return null;
  const t = v instanceof Date ? v.getTime() : new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}

export function decidirNovidade(
  e: EntradaNovidade,
  agora: number = Date.now(),
  janelaDias: number = janelaNovidadeDias(),
): DecisaoNovidade {
  const janela = Math.max(1, janelaDias) * DIA_MS;
  const portas: Array<{ motivo: MotivoNovidade; em: number }> = [];
  const pub = instante(e.publicadoEm);
  const man = instante(e.novidadeEm);
  if (pub != null) portas.push({ motivo: 'idade', em: pub });
  if (man != null) portas.push({ motivo: 'manual', em: man });
  if (!portas.length) return { lancamento: false, motivo: null, entrouEm: null, ate: null };

  // A porta mais RECENTE é a que conta — pra ordem e pra validade. Se a mais
  // recente já venceu, a outra venceu antes dela.
  portas.sort((a, b) => b.em - a.em);
  const ultima = portas[0];
  const dentro = agora - ultima.em <= janela;
  return {
    lancamento: dentro,
    motivo: dentro ? ultima.motivo : null,
    entrouEm: ultima.em,
    ate: dentro ? ultima.em + janela : null,
  };
}

/**
 * A chave de "Novidades": quando a peça entrou pela última vez. 0 = nunca
 * entrou (vai pro fim, estável). Ordenação é `desc` por esta chave.
 */
export function chaveOrdemNovidade(e: EntradaNovidade): number {
  return Math.max(
    instante(e.publicadoEm) ?? 0,
    instante(e.novidadeEm) ?? 0,
    instante(e.novidadeCorEm) ?? 0,
  );
}

/** O que a FICHA da retaguarda mostra ao lado do checkbox "Novidades". */
export interface FichaNovidade {
  /** O que a vitrine mostra AGORA. */
  noAr: boolean;
  motivo: MotivoNovidade | null;
  /** Marcação na mão VIVA (dentro da janela) — é o estado do checkbox. */
  manual: boolean;
  manualEm: string | null;
  manualPor: string | null;
  /** Tinha marcação e ela VENCEU neste dia — a tela conta, pra ninguém achar que sumiu sozinha. */
  manualVencidaEm: string | null;
  /** Entra pela idade (publicada há menos de `janelaDias`), com ou sem marcação. */
  porIdade: boolean;
  publicadoEm: string | null;
  /** Até quando fica no ar, pelo que vale hoje. */
  ate: string | null;
  janelaDias: number;
}

export function fichaNovidade(
  e: EntradaNovidade & { novidadePor?: string | null },
  agora: number = Date.now(),
  janelaDias: number = janelaNovidadeDias(),
): FichaNovidade {
  const dias = Math.max(1, janelaDias);
  const janela = dias * DIA_MS;
  const d = decidirNovidade(e, agora, dias);
  const pub = instante(e.publicadoEm);
  const man = instante(e.novidadeEm);
  const manualViva = man != null && agora - man <= janela;
  const iso = (t: number | null) => (t == null ? null : new Date(t).toISOString());
  return {
    noAr: d.lancamento,
    motivo: d.motivo,
    manual: manualViva,
    manualEm: iso(man),
    manualPor: man != null ? (e.novidadePor ?? null) : null,
    manualVencidaEm: man != null && !manualViva ? iso(man + janela) : null,
    porIdade: pub != null && agora - pub <= janela,
    publicadoEm: iso(pub),
    ate: iso(d.ate),
    janelaDias: dias,
  };
}

/* ────────────────────────────────────────────────────────────────────────────
 * NOVIDADE POR COR (dono, 12/12/2026)
 *
 * "Chegou reposição dessa blusa no off white e vermelho, mas se eu selecionar
 * ela pra novidades vão todas as cores (preto e marinho também), mesmo as que
 * não chegaram agora — eu queria subir as cores específicas."
 *
 * A vitrine mostra UM CARD POR COR (20/08), então marcar a peça inteira punha
 * quatro cards em Novidades pra anunciar duas cores. A marcação na mão ganhou
 * o segundo nível: `SiteProduto.novidadeCores` guarda um carimbo POR COR
 * (`{ "OFF WHITE": { em, por } }`), com a MESMA janela da peça.
 *
 * A regra, cor a cor: a cor está em Novidades quando QUALQUER porta dela está
 * viva — a idade da peça (`publicadoEm`), a marcação da peça inteira
 * (`novidadeEm`) ou o carimbo da própria cor. As duas primeiras valem pra
 * todas as cores, como sempre; o carimbo da cor vale só pra ela.
 *
 * A PEÇA está em Novidades quando pelo menos uma cor VISÍVEL está. Cor
 * marcada que esgotou (ou caiu no piso/grade furada) não segura a peça na
 * página: ela sai e VOLTA sozinha quando a cor volta, enquanto o carimbo valer.
 * ──────────────────────────────────────────────────────────────────────────── */

/** A chave de uma cor — o mesmo `trim + maiúsculas` que o catálogo usa. */
export const chaveDaCor = (nome: unknown): string => String(nome ?? '').trim().toUpperCase();

export interface CarimboDaCor {
  em: number;
  por: string | null;
}

/**
 * `SiteProduto.novidadeCores` (JSON) → mapa por cor. Campo torto, data
 * inválida ou cor sem nome somem em vez de lançar: um JSON estragado numa
 * peça não pode derrubar a montagem do catálogo inteiro.
 */
export function lerNovidadeCores(raw: unknown): Map<string, CarimboDaCor> {
  const out = new Map<string, CarimboDaCor>();
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return out;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [nome, v] of Object.entries(obj as Record<string, unknown>)) {
    const k = chaveDaCor(nome);
    if (!k) continue;
    const bruto = v && typeof v === 'object' ? (v as Record<string, unknown>).em : v;
    const em = instante(bruto as Instante);
    if (em == null) continue;
    const por = v && typeof v === 'object' ? (v as Record<string, unknown>).por : null;
    const atual = out.get(k);
    if (!atual || em > atual.em) out.set(k, { em, por: por ? String(por) : null });
  }
  return out;
}

/** Mapa por cor → o JSON que vai pro banco. Vazio vira `null` (sem marcação). */
export function gravarNovidadeCores(
  m: Map<string, CarimboDaCor>,
): Record<string, { em: string; por: string | null }> | null {
  if (!m.size) return null;
  const out: Record<string, { em: string; por: string | null }> = {};
  for (const [k, c] of [...m.entries()].sort((a, b) => a[0].localeCompare(b[0], 'pt-BR'))) {
    out[k] = { em: new Date(c.em).toISOString(), por: c.por ?? null };
  }
  return out;
}

export interface EntradaNovidadePeca extends EntradaNovidade {
  /** O JSON de `SiteProduto.novidadeCores` — carimbo "chegou hoje" POR COR. */
  novidadeCores?: unknown;
}

export interface DecisaoNovidadePeca extends DecisaoNovidade {
  /** Chave da cor → está em Novidades AGORA. Só as cores que foram passadas. */
  cores: Map<string, boolean>;
  /** A peça está em Novidades, mas NÃO com todas as cores — a vitrine recorta. */
  soAlgumasCores: boolean;
  /** O carimbo mais recente entre as cores passadas (vivo ou não) — entra na ordem. */
  novidadeCorEm: number | null;
}

/**
 * A decisão da peça COM as cores. `coresVisiveis` são as cores que a vitrine
 * mostra (com foto e estoque) — carimbo de cor que não está na vitrine não
 * conta, nem pra entrar nem pra ordenar.
 */
export function decidirNovidadeDaPeca(
  e: EntradaNovidadePeca,
  coresVisiveis: string[],
  agora: number = Date.now(),
  janelaDias: number = janelaNovidadeDias(),
): DecisaoNovidadePeca {
  const janela = Math.max(1, janelaDias) * DIA_MS;
  const base = decidirNovidade(e, agora, janelaDias);
  const carimbos = lerNovidadeCores(e.novidadeCores);
  const cores = new Map<string, boolean>();
  let maisRecente: number | null = null;
  let vivaMaisRecente: number | null = null;
  for (const nome of coresVisiveis) {
    const k = chaveDaCor(nome);
    if (!k) continue;
    const c = carimbos.get(k);
    const viva = c != null && agora - c.em <= janela;
    cores.set(k, base.lancamento || viva);
    if (c && (maisRecente == null || c.em > maisRecente)) maisRecente = c.em;
    if (c && viva && (vivaMaisRecente == null || c.em > vivaMaisRecente)) vivaMaisRecente = c.em;
  }
  if (vivaMaisRecente == null) {
    return { ...base, cores, soAlgumasCores: false, novidadeCorEm: maisRecente };
  }
  if (base.lancamento) {
    // A peça inteira já está dentro (idade ou marcação da peça): todas as cores
    // aparecem. O carimbo da cor só adianta a ordem e estica a validade.
    const entrou = Math.max(base.entrouEm ?? 0, vivaMaisRecente);
    return {
      lancamento: true,
      motivo: vivaMaisRecente > (base.entrouEm ?? 0) ? 'manual' : base.motivo,
      entrouEm: entrou,
      ate: entrou + janela,
      cores,
      soAlgumasCores: false,
      novidadeCorEm: maisRecente,
    };
  }
  return {
    lancamento: true,
    motivo: 'manual',
    entrouEm: vivaMaisRecente,
    ate: vivaMaisRecente + janela,
    cores,
    soAlgumasCores: [...cores.values()].some((v) => !v),
    novidadeCorEm: maisRecente,
  };
}

/** O estado de UMA cor na ficha da retaguarda. */
export interface FichaNovidadeCor {
  cor: string;
  /** Carimbo dentro da janela — é o estado do chip. */
  viva: boolean;
  em: string;
  por: string | null;
  /** Até quando esta cor fica, pelo carimbo dela (null = venceu). */
  ate: string | null;
}

/** Os carimbos por cor, prontos pra tela (vivos e vencidos). */
export function fichaNovidadeCores(
  novidadeCores: unknown,
  agora: number = Date.now(),
  janelaDias: number = janelaNovidadeDias(),
): FichaNovidadeCor[] {
  const janela = Math.max(1, janelaDias) * DIA_MS;
  return [...lerNovidadeCores(novidadeCores).entries()]
    .sort((a, b) => a[0].localeCompare(b[0], 'pt-BR'))
    .map(([cor, c]) => {
      const viva = agora - c.em <= janela;
      return {
        cor,
        viva,
        em: new Date(c.em).toISOString(),
        por: c.por,
        ate: viva ? new Date(c.em + janela).toISOString() : null,
      };
    });
}

/**
 * O RECORTE DA PÁGINA DE NOVIDADES: a peça que entrou só por ALGUMAS cores
 * sai da listagem de novidades com apenas essas cores — é o que faz a
 * vitrine (um card por cor) mostrar o off white e o vermelho sem o preto.
 *
 * Cada cor chega com `lancamento` já decidido (`montarPeca`). Peça com todas
 * as cores dentro, ou sem cor nenhuma, volta INTACTA (a mesma referência).
 * A recortada é uma CÓPIA — o catálogo montado é cache compartilhado — com
 * `coresRecortadas: true`, que o site lê pra montar o card da cor mesmo
 * quando sobra uma só. Grade e total acompanham o recorte, pro filtro de
 * tamanho da página não prometer número que só a cor cortada tem.
 */
export function recortarCoresDaNovidade<
  T extends {
    cores?: Array<{
      lancamento?: boolean;
      estoque?: number;
      tamanhos?: Array<{ label: string; estoque?: number }>;
    }>;
    tamanhos?: Array<{ label: string; estoque?: number; disponivel?: boolean }>;
    estoqueTotal?: number;
  },
>(p: T): T {
  const cores = p.cores ?? [];
  if (!cores.length || cores.every((c) => c.lancamento !== false)) return p;
  const dentro = cores.filter((c) => c.lancamento !== false);
  if (!dentro.length) return p;

  const copia: T & { coresRecortadas: boolean } = { ...p, cores: dentro, coresRecortadas: true };
  copia.estoqueTotal = dentro.reduce((s, c) => s + (Number(c.estoque) || 0), 0);
  // Payload leve (blocos da home) manda cor sem grade: aí a grade da peça fica.
  if (Array.isArray(p.tamanhos) && dentro.every((c) => Array.isArray(c.tamanhos) && c.tamanhos.length)) {
    const porLabel = new Map<string, number>();
    for (const c of dentro) {
      for (const t of c.tamanhos ?? []) {
        porLabel.set(t.label, (porLabel.get(t.label) || 0) + (Number(t.estoque) || 0));
      }
    }
    copia.tamanhos = p.tamanhos
      .filter((t) => porLabel.has(t.label))
      .map((t) => {
        const est = porLabel.get(t.label) || 0;
        return { ...t, estoque: est, disponivel: est > 0 };
      });
  }
  return copia;
}
