/**
 * GRADE FURADA — a cor que perdeu numeração demais sai do site sozinha, e
 * volta sozinha quando a reposição chega (ordem do dono, 13/09/2026).
 *
 * O problema que ela resolve: a cliente plus size entra pelo card, escolhe a
 * cor e descobre no ÚLTIMO clique que justamente o número dela não tem. Peça
 * com meia grade não vende mais por estar no ar — ela gasta o clique, ensina
 * que "a Lurd's nunca tem meu número" e ainda concorre com a peça que tem
 * grade cheia na mesma prateleira da vitrine.
 *
 * ── A MESMA FAMÍLIA DO PISO POR COR ──
 *
 * Isto é irmão do `ESTOQUE_MINIMO_COR` (piso de 10 peças por cor, 13/08): o
 * corte é DINÂMICO — não grava flag, não despublica nada, não pede
 * republicação. A cor some enquanto está furada e reaparece na montagem
 * seguinte do catálogo assim que o tamanho que faltava entra no
 * `wincred_estoque` (remessa recebida, devolução, realinhamento). Por isso
 * "reativar quando a reposição chegar" não é um segundo job: é a ausência
 * dele. Gravar "fora do site" aqui seria criar uma fila de republicação
 * manual que ninguém ia rodar — e peça boa ficaria fora do ar por meses.
 *
 * ── MEDIDO NA VITRINE DE PRODUÇÃO (13/09/2026, 595 peças / 837 cores) ──
 *
 *   limite 2 (o escolhido): 69 cores somem → 44 peças saem (7,4%) e 918 peças
 *   físicas ficam escondidas; 12 peças perdem SÓ algumas bolinhas e seguem no
 *   ar com as cores de grade cheia. Distribuição por cor: 525 com grade
 *   cheia, 176 com 1 buraco, 67 com 2, 69 com 3+.
 *
 * O limite é por COR, não por peça, porque é a cor que a cliente escolhe
 * antes do número: peça com 3 cores onde só uma está furada segue vendendo as
 * outras duas. A peça inteira sai quando NÃO SOBRA cor — pelo caminho de
 * esgotado que já existe (`disponivel: false` → `catalogoDaVitrine`).
 */

/** Tamanho de uma cor, do jeito que `montarPeca` monta. */
export type TamanhoDaCor = { label: string; estoque?: number | null };

/** `0` desliga a régua inteira sem deploy (a cor furada volta a aparecer). */
export function gradeFuradaLigada(): boolean {
  return process.env.SITE_GRADE_FURADA !== '0';
}

/**
 * Quantas numerações podem faltar antes da cor sair. Default 2 = "mais do que
 * 2 numerações zeradas sai" (ordem do dono). Ajustável sem deploy pelo
 * Railway; `0` aqui é o EXTREMO OPOSTO de desligar — exige grade cheia.
 */
export function maxTamanhosZerados(): number {
  const bruto = Number(process.env.SITE_MAX_TAM_ZERADOS);
  return Number.isFinite(bruto) && bruto >= 0 ? Math.trunc(bruto) : 2;
}

/**
 * EXCEÇÃO POR COR — a cor que o dono mandou ficar no ar MESMO furada
 * (ordem do dono, 13/12/2026: "sim, libere o Preto").
 *
 * O caso que a criou: 207372/PRETO tinha 91 peças na rede, 88 delas em 56, 58
 * e 60, e nenhuma loja com 48, 50 ou 52. A régua escondia a cor (certo, pela
 * regra) e com ela 88 peças de numeração grande que só vendiam no balcão —
 * com anúncio rodando pra essa mesma peça. Realinhar não resolve: o número
 * falta na REDE, não numa loja. Só reposição devolve a cor sozinha.
 *
 * `SITE_GRADE_FURADA_LIBERADAS` = lista `REF:COR` separada por vírgula ou
 * ponto e vírgula (`207372:PRETO, BMM-100:MILITAR`). Vale sem deploy de código.
 *
 * ⚠️ É exceção SÓ a esta régua. A cor liberada continua obedecendo o "fora do
 * site" da ficha e o piso de 10 peças por cor — liberar meia grade não é
 * liberar cor que acabou. E a cliente vê os números zerados riscados, como em
 * qualquer cor com 1 ou 2 buracos.
 *
 * ⚠️ Não some sozinha: quando a reposição chegar a entrada vira letra morta
 * (a cor passaria na régua de qualquer jeito), mas se a grade PIORAR ela
 * segue no ar até cair no piso. Quem tira é quem pôs — apagar da env.
 */
function chaveLiberada(ref: unknown, cor: unknown): string {
  const limpa = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
  return `${limpa(ref)}:${limpa(cor)}`;
}

export function coresLiberadas(): Set<string> {
  const fora = new Set<string>();
  for (const pedaco of String(process.env.SITE_GRADE_FURADA_LIBERADAS ?? '').split(/[,;]/)) {
    const corte = pedaco.indexOf(':');
    if (corte <= 0) continue;
    const ref = pedaco.slice(0, corte);
    const cor = pedaco.slice(corte + 1);
    if (!ref.trim() || !cor.trim()) continue;
    fora.add(chaveLiberada(ref, cor));
  }
  return fora;
}

/**
 * A cor está na lista de exceção? Recebe as REFs pelas quais a cor atende —
 * numa família a dona da cor pode ser a irmã, e quem digita a env olha a REF
 * que está na tela, que pode ser qualquer uma das duas.
 */
export function gradeLiberada(refs: Array<string | null | undefined>, cor: string): boolean {
  const liberadas = coresLiberadas();
  if (!liberadas.size) return false;
  return refs.some((ref) => !!ref && liberadas.has(chaveLiberada(ref, cor)));
}

export type VeredictoGrade = {
  /** true = esconder esta cor da vitrine enquanto a reposição não chega. */
  furada: boolean;
  /** Os números que faltam — é o que a matriz precisa ver pra repor. */
  faltando: string[];
};

/**
 * O veredicto de uma cor.
 *
 * ⚠️ Conta o que ESTÁ CADASTRADO na cor, não a grade da casa (46–60): cor que
 * o fornecedor só entrega em 3 números não é "grade furada", é a grade dela.
 * Comparar com 46–60 tiraria do ar toda peça de grade curta — e são elas que
 * chegam em coleção pequena.
 *
 * Cor ZERADA INTEIRA não é problema desta régua: ela já sai antes, no filtro
 * de estoque da bolinha. Aqui interessa a cor que ainda tem peça na arara.
 */
export function veredictoDaGrade(tamanhos: TamanhoDaCor[] | null | undefined): VeredictoGrade {
  const grade = (tamanhos ?? []).filter((t) => t && t.label);
  const faltando = grade.filter((t) => !(Number(t.estoque ?? 0) > 0)).map((t) => String(t.label));
  if (!gradeFuradaLigada()) return { furada: false, faltando };
  // Grade inteira zerada = peça/cor esgotada, caminho que já existe. Cortar
  // aqui também trocaria o motivo que a tela de cores mostra ("grade furada"
  // numa cor que não tem NADA) e esconderia o esgotamento de verdade.
  if (!grade.length || faltando.length === grade.length) return { furada: false, faltando };
  return { furada: faltando.length > maxTamanhosZerados(), faltando };
}
