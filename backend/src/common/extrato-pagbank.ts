/**
 * EXTRATO PAGBANK (API clássica de transações) — as réguas puras do
 * conciliador `pdv/conferencia-extrato.service.ts`, num lugar só e com spec.
 *
 * Nasceu do conserto de 21/12/2026: o robô rodava desde 20/08 e NUNCA conferiu
 * um pedido. Dois defeitos, um escondendo o outro:
 *
 *  1. DATA EM UTC. A API lê `initialDate`/`finalDate` como hora de BRASÍLIA,
 *     sem fuso. `toISOString()` manda UTC — 3 h à frente — e a data final cai
 *     no futuro: HTTP 400 `13009 finalDate must be lower than allowed limit`
 *     em TODO ciclo. (`janelaPagbank`)
 *
 *  2. CASAMENTO SÓ POR VALOR. A conta PagBank é UMA pra todas as lojas
 *     (~500 transações pagas por semana). Com a data certa, o ensaio a seco
 *     contra produção mostrou 2 pedidos SEM prova (ON-001787 e ON-001773)
 *     sendo "provados" pelo PIX de OUTRA venda de mesmo valor. Carimbar isso
 *     libera separação de pedido que ninguém pagou. (`donoDaTransacao`)
 */

const TRES_HORAS_MS = 3 * 3600 * 1000;

/**
 * Folga da data final. A API recusa data no futuro; "agora" exato passou no
 * teste de 21/12, mas o relógio do Railway e o do PagBank não são o mesmo.
 */
export const MARGEM_FINAL_MS = 2 * 60 * 1000;

/** `YYYY-MM-DDTHH:mm` na hora de Brasília (UTC−3 fixo: sem horário de verão desde 2019). */
export function dataPagbank(d: Date): string {
  return new Date(d.getTime() - TRES_HORAS_MS).toISOString().slice(0, 16);
}

/** Janela da consulta: de `desde` até agora menos a folga, nunca no futuro. */
export function janelaPagbank(desde: Date, agora: Date = new Date()): { initialDate: string; finalDate: string } {
  const fim = new Date(agora.getTime() - MARGEM_FINAL_MS);
  const ini = desde.getTime() < fim.getTime() ? desde : fim;
  return { initialDate: dataPagbank(ini), finalDate: dataPagbank(fim) };
}

/**
 * O que o PagBank respondeu quando recusou — o corpo do erro é XML
 * (`<errors><error><code>13009</code><message>…</message></error></errors>`).
 * Sem isto o log só dizia "Request failed with status code 400", e foi assim
 * que o 13009 ficou 4 meses sem ninguém ler.
 */
export function erroDoPagbank(corpo: unknown): string {
  const xml = typeof corpo === 'string' ? corpo : '';
  const codigos = [...xml.matchAll(/<code>([^<]*)<\/code>/g)].map((m) => m[1].trim());
  const mensagens = [...xml.matchAll(/<message>([^<]*)<\/message>/g)].map((m) => m[1].trim());
  const pares = codigos.map((c, i) => `${c} ${mensagens[i] ?? ''}`.trim()).filter(Boolean);
  if (pares.length) return pares.join(' ; ');
  return xml.replace(/\s+/g, ' ').trim().slice(0, 160);
}

export type DonoDaTransacao = 'propria' | 'outra' | 'sem-dono';

const UUID_NO_INICIO = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * De quem é a transação, pela `reference`.
 *
 * Toda cobrança que o Flow cria leva a referência da venda: `<saleId>:<loja>`
 * (PDV, venda online, link) ou `LP-…` (site). Transação com referência do Flow
 * JÁ TEM DONA — só prova o pedido da própria venda. Transação sem referência
 * (maquininha, link feito no app do PagBank) não nasceu no Flow: `sem-dono`.
 */
export function donoDaTransacao(reference: string | null | undefined, saleId: string | null | undefined): DonoDaTransacao {
  const ref = String(reference ?? '').trim();
  if (!ref) return 'sem-dono';
  const sale = String(saleId ?? '').trim();
  if (sale && ref.toLowerCase().startsWith(sale.toLowerCase())) return 'propria';
  if (UUID_NO_INICIO.test(ref) || /^LP-/i.test(ref)) return 'outra';
  return 'sem-dono';
}

export interface TransacaoExtrato {
  code: string;
  valor: number;
  data: Date;
  reference?: string | null;
}

export interface PedidoCandidato {
  id: string;
  total: number;
  criadoEm: Date;
  /** `pdvSaleId` do checkoutInfo — a venda do PDV que gerou o pedido */
  saleId?: string | null;
}

export interface Casamento<P extends PedidoCandidato = PedidoCandidato> {
  pedido: P;
  tx: TransacaoExtrato;
  dono: Exclude<DonoDaTransacao, 'outra'>;
}

const ANTES_MS = 12 * 3600 * 1000;
const DEPOIS_MS = 48 * 3600 * 1000;

/**
 * Casamento CONSERVADOR pedido × transação (dinheiro não admite chute):
 *   - valor IGUAL (±R$ 0,01);
 *   - transação entre 12 h antes e 48 h depois da criação do pedido;
 *   - transação de OUTRA venda do Flow nunca entra (a guarda);
 *   - transação da PRÓPRIA venda é certeza: casa direto, sem disputa;
 *   - transação `sem-dono` só casa 1:1 sem ambiguidade: pedido com 2
 *     possíveis, ou transação disputada por 2 pedidos, não casa — fica pra
 *     conferência humana.
 *
 * Devolve TODOS os casamentos limpos, dizendo de quem é a transação. Quem
 * chama decide o que fazer com `sem-dono` (ver o serviço).
 */
export function casarExtrato<P extends PedidoCandidato>(pedidos: P[], txs: TransacaoExtrato[]): Casamento<P>[] {
  const propria = new Map<string, TransacaoExtrato>();
  const semDono = new Map<string, TransacaoExtrato[]>();

  for (const p of pedidos) {
    const total = Number(p.total) || 0;
    if (total <= 0) continue;
    const criado = p.criadoEm.getTime();
    for (const tx of txs) {
      if (Math.abs(tx.valor - total) > 0.01) continue;
      const t = tx.data.getTime();
      if (t < criado - ANTES_MS || t > criado + DEPOIS_MS) continue;
      const dono = donoDaTransacao(tx.reference, p.saleId);
      if (dono === 'outra') continue;
      if (dono === 'propria') {
        if (!propria.has(p.id)) propria.set(p.id, tx);
        continue;
      }
      const lista = semDono.get(p.id) ?? [];
      lista.push(tx);
      semDono.set(p.id, lista);
    }
  }

  // Disputa de transação sem dono: só entre pedidos que NÃO têm a própria.
  const disputa = new Map<string, number>();
  for (const p of pedidos) {
    if (propria.has(p.id)) continue;
    for (const tx of semDono.get(p.id) ?? []) disputa.set(tx.code, (disputa.get(tx.code) ?? 0) + 1);
  }

  const out: Casamento<P>[] = [];
  for (const p of pedidos) {
    const dela = propria.get(p.id);
    if (dela) {
      out.push({ pedido: p, tx: dela, dono: 'propria' });
      continue;
    }
    const lista = semDono.get(p.id) ?? [];
    if (lista.length !== 1) continue; // 0 = nada; 2+ = ambíguo
    if ((disputa.get(lista[0].code) ?? 0) !== 1) continue; // transação disputada
    out.push({ pedido: p, tx: lista[0], dono: 'sem-dono' });
  }
  return out;
}
