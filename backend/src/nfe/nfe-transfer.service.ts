import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { WincredCatalogService } from '../wincred-mirror/wincred-catalog.service';
import { NfeSequenceService } from './nfe-sequence.service';
import { signXmlNfeWithA1, transmitNfeSefazSp, cancelNfceSefazSp } from '../pdv/nfce-sefaz';
import { SEFAZ_SP_NFE_ENDPOINTS, HOMOLOG_FRASE } from './nfe-sefaz-endpoints';
import { contaQueCobrouAVenda } from '../common/emitente-venda-online';
import { rejeicaoDeSomatorioContraditoria, verAplicDaResposta } from '../common/nfe-somatorios';
import {
  planejarNotas,
  pecasDaNota,
  textoInfCplLote,
  remessasDaNota,
  ondeNotaDasRemessas,
  maxItensPorNota,
  RemessaDoLote,
  NotaPlanejada,
  chaveDocGiga,
  prefixoAteTeto,
  textoInfCplGiga,
} from '../common/nfe-lote-transferencia';

/** UF → código IBGE (cUF). Só os estados que a rede opera; expandir se preciso. */
// ═══ REGRAS FISCAIS DE VENDA (tabela do contador, 28/07/26) ══════════════
// CFOP decidido AUTOMATICAMENTE (usuário nunca escolhe):
//   mesmo estado → 5102 · interestadual c/ IE → 6102 · interestadual s/ IE → 6108
// Alíquota interestadual a partir de SP: 7% pra N/NE/CO + ES; 12% pra S/SE.
const UF_ALIQ_INTER_7 = new Set(['AC', 'AL', 'AM', 'AP', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'PA', 'PB', 'PE', 'PI', 'RN', 'RO', 'RR', 'SE', 'TO']);
// Alíquota INTERNA (modal) de cada UF pro DIFAL — CONFERIR COM O CONTADOR;
// ajustável sem deploy via NFE_UF_ALIQ_JSON ('{"RJ":22,"BA":20.5,...}').
const UF_ALIQ_INTERNA_DEFAULT: Record<string, number> = {
  AC: 19, AL: 20, AM: 20, AP: 18, BA: 20.5, CE: 20, DF: 20, ES: 17, GO: 19,
  MA: 23, MG: 18, MS: 17, MT: 17, PA: 19, PB: 20, PE: 20.5, PI: 22.5, PR: 19.5,
  RJ: 22, RN: 20, RO: 19.5, RR: 20, RS: 17, SC: 17, SE: 20, SP: 18, TO: 20,
};
// FCP (fundo de combate à pobreza) por UF destino — default só RJ 2%;
// ajustável via NFE_UF_FCP_JSON. Conferir com o contador.
const UF_FCP_DEFAULT: Record<string, number> = { RJ: 2 };

function aliqInternaUF(uf: string): number {
  try { const j = JSON.parse(process.env.NFE_UF_ALIQ_JSON || '{}'); if (j[uf] != null) return Number(j[uf]); } catch { /* JSON inválido → default */ }
  return UF_ALIQ_INTERNA_DEFAULT[uf] ?? 18;
}
function fcpUF(uf: string): number {
  try { const j = JSON.parse(process.env.NFE_UF_FCP_JSON || '{}'); if (j[uf] != null) return Number(j[uf]); } catch { /* idem */ }
  return UF_FCP_DEFAULT[uf] ?? 0;
}
function aliqInterSaidaSP(destUF: string): number {
  return UF_ALIQ_INTER_7.has(destUF) ? 7 : 12;
}
/** Regra central do CFOP de venda (árvore do contador). */
export function cfopVenda(origemUF: string, destUF: string, destTemIE: boolean): { cfop: string; natOp: string } {
  if (origemUF === destUF) return { cfop: '5102', natOp: 'VENDA DE MERCADORIA ADQUIRIDA DE TERCEIROS' };
  if (destTemIE) return { cfop: '6102', natOp: 'VENDA DE MERCADORIA ADQUIRIDA DE TERCEIROS' };
  // natOp tem LIMITE DE 60 CARACTERES no schema — o texto antigo tinha 61 e
  // TODA venda interestadual caía com cStat 225 genérico (29/07, meio dia de caça).
  return { cfop: '6108', natOp: 'VENDA DE MERC. ADQ. DE TERCEIROS A NAO CONTRIBUINTE' };
}

const CUF_BY_UF: Record<string, string> = {
  SP: '35', RJ: '33', MG: '31', ES: '32', PR: '41', SC: '42', RS: '43',
  BA: '29', GO: '52', DF: '53', MS: '50', MT: '51', PE: '26', CE: '23',
};

interface StoreFiscal {
  storeCode: string;
  cnpj: string;
  ie: string;
  razaoSocial: string;
  fantasia: string;
  /** true = emitindo pela identidade de OUTRA empresa (matchRaiz) — a
   *  sequência legada da loja física NÃO vale pra esse CNPJ. */
  identidadeEmprestada?: boolean;
  uf: string;
  ambiente: '1' | '2';
  regime: string;
  certPfxB64: string;
  certPfxPass: string;
  ender: {
    logradouro: string; numero: string; complemento?: string; bairro: string;
    municipio: string; cep: string; uf: string; codMunicipio: string; fone?: string;
  };
}

@Injectable()
export class NfeTransferService {
  private readonly logger = new Logger(NfeTransferService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: WincredCatalogService,
    private readonly seq: NfeSequenceService,
  ) {}

  // ── público ───────────────────────────────────────────────────────────

  /**
   * Emite a NF-e modelo 55 de transferência de UM RealignmentShipment.
   * Idempotente: se já existe NfeDoc autorizada pra esse shipment, devolve ela.
   * Fase 1: homologação (ambiente vem do NfceConfig da loja de origem).
   */
  async emitForShipment(
    shipmentId: string,
    opts: { userId?: string | null; serie?: string; startNumero?: number } = {},
  ) {
    const shipment = await this.prisma.realignmentShipment.findUnique({
      where: { id: shipmentId },
    });
    if (!shipment) throw new NotFoundException('Remessa não encontrada');
    this.checarLojaBloqueada(shipment);

    // Idempotência: não reemitir o que já foi autorizado — inclusive quando a
    // remessa já está coberta por uma nota do LOTE.
    const jaAutorizada = await this.prisma.nfeDoc.findFirst({
      where: { ...ondeNotaDasRemessas([shipmentId]), status: 'authorized' } as any,
    });
    if (jaAutorizada) {
      return { ok: true, jaEmitida: true, doc: this.publicDoc(jaAutorizada) };
    }

    const data = await this.buildTransferData(shipment, { requireCert: true });
    const { origem, destino, items, warnings, cfop, interestadual } = data;
    const valorTotal = data.valorTotal;

    this.checarMesmaEmpresa(origem, destino);

    const { autorizada, updated } = await this.transmitirTransferencia({
      shipmentId, shipmentIds: [], origem, destino, items, valorTotal, cfop, interestadual,
      remCode: shipment.code,
      // Transporte da remessa (dono 29/07): Correios → modFrete 9; próprio → default (3)
      modFrete: this.transporteDaRemessa(shipment, items) === 'correios' ? '9' : undefined,
      userId: opts.userId, serie: opts.serie, startNumero: opts.startNumero,
    });

    return {
      ok: autorizada,
      jaEmitida: false,
      doc: this.publicDoc(updated),
      warnings,
    };
  }

  // ── NF-e EM LOTE (dono, 28/11/2026) ──────────────────────────────────
  // "Gerar nota fiscal de tudo que Campinas recebeu nos últimos 3 meses — eu
  // não gerei — juntando as remessas pra não sair um monte de notas; é nota
  // de transferência 5152, não pode gerar imposto." Cada nota carrega as
  // LINHAS REAIS das remessas que ela cobre (as que já moveram o estoque);
  // a régua de agrupamento é common/nfe-lote-transferencia.ts.

  /** PRÉVIA do lote: o que vai virar nota, o que fica de fora e por quê —
   *  sem numerar, sem assinar, sem transmitir. */
  async previewLote(p: { toStoreCode: string; de: string; ate?: string }) {
    const plano = await this.planoDoLote(p, { requireCert: false });
    const notas = plano.notas.map((n, i) => ({
      ordem: i + 1,
      emitente: { storeCode: n.origem.storeCode, cnpj: n.origem.cnpj, razaoSocial: n.origem.razaoSocial, ambiente: n.origem.ambiente },
      destinatario: { storeCode: n.destino.storeCode, cnpj: n.destino.cnpj, razaoSocial: n.destino.razaoSocial },
      cfop: n.cfop,
      natOp: 'TRANSFERENCIA DE MERC ADQ TERCEIROS',
      remessas: n.plan.remessas.map((r) => r.code),
      shipmentIds: n.plan.remessas.map((r) => r.id),
      itens: n.items.length,
      pecas: n.items.reduce((s, it) => s + it.qty, 0),
      valorTotal: Math.round(n.valorTotal * 100) / 100,
      infCpl: textoInfCplLote(n.plan),
      warnings: n.warnings,
    }));
    return {
      ok: true,
      imposto: 'ZERO — ICMS CST 90 + cBenef SP099000; PIS/COFINS sem destaque',
      notas,
      excluidas: plano.excluidas,
      jaComNota: plano.jaComNota,
      totais: {
        notas: notas.length,
        remessas: notas.reduce((s, n) => s + n.remessas.length, 0),
        pecas: notas.reduce((s, n) => s + n.pecas, 0),
        valorTotal: Math.round(notas.reduce((s, n) => s + n.valorTotal, 0) * 100) / 100,
      },
    };
  }

  /** EMITE o lote. Recalcula o plano e só segue se as remessas forem
   *  EXATAMENTE as da prévia que a pessoa conferiu. Para na primeira nota
   *  recusada — rodar de novo retoma (remessa com nota autorizada sai do plano). */
  async emitLote(p: { toStoreCode: string; de: string; ate?: string; shipmentIds: string[]; userId?: string | null }) {
    const plano = await this.planoDoLote(p, { requireCert: true });
    const doPlano = plano.notas.flatMap((n) => n.plan.remessas.map((r) => r.id)).sort();
    const conferidas = [...new Set((p.shipmentIds || []).map(String))].sort();
    if (!doPlano.length) throw new BadRequestException('Nenhuma remessa sem nota nesse período — nada a emitir.');
    if (doPlano.join(',') !== conferidas.join(',')) {
      throw new BadRequestException(
        'A lista de remessas mudou desde a prévia (chegou caixa nova ou alguma já ganhou nota). Refaça a prévia e confira de novo antes de emitir.',
      );
    }
    const resultados: any[] = [];
    for (const n of plano.notas) {
      const { autorizada, updated } = await this.transmitirTransferencia({
        shipmentId: null,
        shipmentIds: n.plan.remessas.map((r) => r.id),
        origem: n.origem, destino: n.destino, items: n.items, valorTotal: n.valorTotal,
        cfop: n.cfop, interestadual: n.interestadual,
        remCode: n.plan.remessas[0].code,
        infCpl: textoInfCplLote(n.plan),
        impostoZero: true,
        userId: p.userId ?? null,
      });
      resultados.push({
        ok: autorizada,
        remessas: n.plan.remessas.map((r) => r.code),
        valorTotal: Math.round(n.valorTotal * 100) / 100,
        doc: this.publicDoc(updated),
      });
      this.logger.log(
        `[nfe-lote] ${n.origem.storeCode}→${n.destino.storeCode} nº ${updated.numero}: ${updated.status} ` +
          `(${updated.cStat || '-'} ${updated.xMotivo || ''}) · ${n.plan.remessas.length} remessa(s)`,
      );
      if (!autorizada) break;
    }
    return {
      ok: resultados.length === plano.notas.length && resultados.every((r) => r.ok),
      emitidas: resultados.filter((r) => r.ok).length,
      totalPlanejado: plano.notas.length,
      resultados,
    };
  }

  private async planoDoLote(p: { toStoreCode: string; de: string; ate?: string }, opts: { requireCert: boolean }) {
    const to = String(p.toStoreCode || '').trim();
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    if (!to) throw new BadRequestException('Informe a loja de destino.');
    if (!iso.test(String(p.de || ''))) throw new BadRequestException('Informe a data inicial (De) no formato AAAA-MM-DD.');
    if (p.ate && !iso.test(p.ate)) throw new BadRequestException('Data final (Até) inválida.');
    const gte = new Date(`${p.de}T00:00:00-03:00`);
    const lte = p.ate ? new Date(`${p.ate}T23:59:59.999-03:00`) : new Date();

    const shipments: any[] = await this.prisma.realignmentShipment.findMany({
      where: { toStoreCode: to, status: 'received', receivedAt: { gte, lte } },
      orderBy: { receivedAt: 'asc' },
    });
    const excluidas: Array<{ code: string; de: string; motivo: string }> = [];
    if (!shipments.length) return { notas: [] as any[], excluidas, jaComNota: 0 };

    // Já coberta por nota autorizada — ou com nota em voo (assinada e sem
    // resposta): emitir de novo poderia duplicar documento.
    const docs: any[] = await this.prisma.nfeDoc.findMany({
      where: { ...ondeNotaDasRemessas(shipments.map((s) => s.id)), status: { in: ['authorized', 'pending', 'signed'] } } as any,
      select: { shipmentId: true, shipmentIds: true, status: true, numero: true } as any,
    });
    const cobertas = new Map<string, any>();
    for (const d of docs) for (const id of remessasDaNota(d)) if (!cobertas.has(id) || d.status === 'authorized') cobertas.set(id, d);
    let jaComNota = 0;

    const rows: any[] = await this.prisma.transferOrder.findMany({
      where: { shipmentId: { in: shipments.map((s) => s.id) }, realignmentStatus: { not: 'cancelled' } } as any,
      select: { shipmentId: true, codigoBipado: true, qtyOrigem: true, descricao: true } as any,
    });
    const rowsPor = new Map<string, any[]>();
    for (const r of rows) {
      const arr = rowsPor.get(r.shipmentId) || [];
      arr.push(r);
      rowsPor.set(r.shipmentId, arr);
    }

    const destino = await this.loadStoreFiscal(to, { requireCert: false });
    const origens = new Map<string, StoreFiscal | Error>();
    const descricaoPorSku = new Map<string, string>();
    const remessas: RemessaDoLote[] = [];
    const fiscalPorCnpj = new Map<string, StoreFiscal>();

    for (const s of shipments) {
      const doc = cobertas.get(s.id);
      if (doc?.status === 'authorized') { jaComNota++; continue; }
      if (doc) { excluidas.push({ code: s.code, de: s.fromStoreCode, motivo: `NF-e nº ${doc.numero} assinada e sem resposta da SEFAZ — confira na lista de NF-e antes` }); continue; }
      try { this.checarLojaBloqueada(s); } catch (e: any) { excluidas.push({ code: s.code, de: s.fromStoreCode, motivo: e?.message || String(e) }); continue; }

      if (!origens.has(s.fromStoreCode)) {
        try {
          origens.set(s.fromStoreCode, await this.loadStoreFiscal(s.fromStoreCode, {
            ...opts, matchRaiz: destino.cnpj.slice(0, 8), preferStoreCode: to, excludeCnpj: destino.cnpj,
          }));
        } catch (e: any) {
          origens.set(s.fromStoreCode, e instanceof Error ? e : new Error(String(e)));
        }
      }
      const origem = origens.get(s.fromStoreCode)!;
      if (origem instanceof Error) { excluidas.push({ code: s.code, de: s.fromStoreCode, motivo: origem.message }); continue; }
      try { this.checarMesmaEmpresa(origem, destino); } catch (e: any) { excluidas.push({ code: s.code, de: s.fromStoreCode, motivo: e?.message || String(e) }); continue; }

      const linhas = rowsPor.get(s.id) || [];
      if (!linhas.length) { excluidas.push({ code: s.code, de: s.fromStoreCode, motivo: 'Remessa sem peças (todas canceladas)' }); continue; }
      const semCodigo = linhas.filter((r) => !String(r.codigoBipado || '').trim()).length;
      if (semCodigo) { excluidas.push({ code: s.code, de: s.fromStoreCode, motivo: `${semCodigo} peça(s) sem código — a nota sairia incompleta` }); continue; }

      const pecas = new Map<string, number>();
      for (const r of linhas) {
        const sku = String(r.codigoBipado).trim();
        pecas.set(sku, (pecas.get(sku) || 0) + (r.qtyOrigem || 1));
        if (r.descricao && !descricaoPorSku.has(sku)) descricaoPorSku.set(sku, r.descricao);
      }
      fiscalPorCnpj.set(origem.cnpj, origem);
      remessas.push({ id: s.id, code: s.code, emitenteCnpj: origem.cnpj, destinoCnpj: destino.cnpj, receivedAt: s.receivedAt, pecas });
    }

    const planos = planejarNotas(remessas, maxItensPorNota(process.env.NFE_LOTE_MAX_ITENS));
    const notas: Array<{
      plan: NotaPlanejada; origem: StoreFiscal; destino: StoreFiscal; cfop: string; interestadual: boolean;
      items: Array<{ sku: string; ean: string; xProd: string; ncm: string; cfop: string; qty: number; vUn: number; vProd: number }>;
      valorTotal: number; warnings: string[];
    }> = [];
    for (const plan of planos) {
      const origem = fiscalPorCnpj.get(plan.emitenteCnpj)!;
      const interestadual = origem.ender.uf !== destino.ender.uf;
      const cfop = interestadual ? '6152' : '5152';
      const warnings: string[] = [];
      const items = await this.itensACusto(
        [...pecasDaNota(plan)].map(([sku, qty]) => ({ sku, qty, descricao: descricaoPorSku.get(sku) })),
        cfop,
        warnings,
      );
      notas.push({ plan, origem, destino, cfop, interestadual, items, valorTotal: items.reduce((s, i) => s + i.vProd, 0), warnings });
    }
    return { notas, excluidas, jaComNota };
  }

  // ── NF-e dos documentos do GIGA (dono, 28/11/2026) ────────────────────
  // Transferências da matriz LURDS pra Campinas feitas no sistema anterior
  // (jan/2025–mar/2026) sem nota. Fonte: giga_transferencia_item (peça a
  // peça, por documento). Emitente SEMPRE a LURDS matriz (loja 13, CNPJ
  // raiz 30 — ordem do dono), sem imposto, do documento mais antigo pro mais
  // novo até o TETO de valor pedido.

  async previewLoteGiga(p: { destino: string; origens: string[]; de: string; ate: string; teto: number }) {
    const plano = await this.planoDoLoteGiga(p, { requireCert: false });
    return {
      ok: true,
      imposto: 'ZERO — ICMS CST 90 + cBenef SP099000; PIS/COFINS sem destaque',
      emitente: { storeCode: plano.origem.storeCode, cnpj: plano.origem.cnpj, razaoSocial: plano.origem.razaoSocial, ambiente: plano.origem.ambiente },
      destinatario: { storeCode: plano.destino.storeCode, cnpj: plano.destino.cnpj, razaoSocial: plano.destino.razaoSocial },
      notas: plano.notas.map((n, i) => ({
        ordem: i + 1,
        documentos: n.plan.remessas.map((r) => r.code),
        chaves: n.plan.remessas.map((r) => r.id),
        de: n.de,
        ate: n.ate,
        itens: n.items.length,
        pecas: n.items.reduce((s, it) => s + it.qty, 0),
        valorTotal: Math.round(n.valorTotal * 100) / 100,
      })),
      totais: {
        notas: plano.notas.length,
        documentos: plano.escolhidos,
        pecas: plano.notas.reduce((s, n) => s + n.items.reduce((a, it) => a + it.qty, 0), 0),
        valorTotal: plano.soma,
        teto: p.teto,
        periodoCoberto: plano.periodo,
      },
      fora: plano.fora,
      jaComNota: plano.jaComNota,
      semCusto: plano.semCusto,
      avisos: plano.avisos.slice(0, 40),
    };
  }

  async emitLoteGiga(p: { destino: string; origens: string[]; de: string; ate: string; teto: number; chaves: string[]; userId?: string | null }) {
    const plano = await this.planoDoLoteGiga(p, { requireCert: true });
    const doPlano = plano.notas.flatMap((n) => n.plan.remessas.map((r) => r.id)).sort();
    const conferidas = [...new Set((p.chaves || []).map(String))].sort();
    if (!doPlano.length) throw new BadRequestException('Nenhum documento do Giga sem nota nesse período — nada a emitir.');
    if (doPlano.join(',') !== conferidas.join(',')) {
      throw new BadRequestException('A lista de documentos mudou desde a prévia. Refaça a prévia e confira de novo antes de emitir.');
    }
    const resultados: any[] = [];
    for (const n of plano.notas) {
      const { autorizada, updated } = await this.transmitirTransferencia({
        shipmentId: null,
        shipmentIds: n.plan.remessas.map((r) => r.id),
        origem: plano.origem, destino: plano.destino, items: n.items, valorTotal: n.valorTotal,
        cfop: plano.cfop, interestadual: plano.interestadual,
        remCode: n.plan.remessas[0].code,
        infCpl: textoInfCplGiga(n.plan),
        impostoZero: true,
        userId: p.userId ?? null,
      });
      resultados.push({
        ok: autorizada,
        documentos: n.plan.remessas.length,
        valorTotal: Math.round(n.valorTotal * 100) / 100,
        doc: this.publicDoc(updated),
      });
      this.logger.log(
        `[nfe-giga] ${plano.origem.storeCode}→${plano.destino.storeCode} nº ${updated.numero}: ${updated.status} ` +
          `(${updated.cStat || '-'} ${updated.xMotivo || ''}) · ${n.plan.remessas.length} doc(s) · R$ ${n.valorTotal.toFixed(2)}`,
      );
      if (!autorizada) break;
    }
    return {
      ok: resultados.length === plano.notas.length && resultados.every((r) => r.ok),
      emitidas: resultados.filter((r) => r.ok).length,
      totalPlanejado: plano.notas.length,
      resultados,
    };
  }

  private async planoDoLoteGiga(
    p: { destino: string; origens: string[]; de: string; ate: string; teto: number },
    opts: { requireCert: boolean },
  ) {
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    const destinoCode = String(p.destino || '').trim();
    const origens = (p.origens || []).map((o) => String(o).trim()).filter(Boolean);
    const teto = Number(p.teto);
    if (!destinoCode || !origens.length) throw new BadRequestException('Informe origem(ns) e destino.');
    if (!iso.test(String(p.de || '')) || !iso.test(String(p.ate || ''))) throw new BadRequestException('Informe De e Até (AAAA-MM-DD).');
    if (!Number.isFinite(teto) || teto <= 0 || teto > 5_000_000) throw new BadRequestException('Teto de valor inválido (entre R$ 1 e R$ 5 milhões).');

    const destino = await this.loadStoreFiscal(destinoCode, { requireCert: false });
    const emitenteCode = String(process.env.NFE_GIGA_EMITENTE || '13').trim();
    const origem = await this.loadStoreFiscal(emitenteCode, {
      ...opts, matchRaiz: destino.cnpj.slice(0, 8), excludeCnpj: destino.cnpj,
    });
    this.checarMesmaEmpresa(origem, destino);
    const interestadual = origem.ender.uf !== destino.ender.uf;
    const cfop = interestadual ? '6152' : '5152';

    const linhas: any[] = await (this.prisma as any).gigaTransferenciaItem.findMany({
      where: {
        ljDestino: destinoCode,
        ljOrigem: { in: origens },
        data: { gte: new Date(`${p.de}T00:00:00Z`), lte: new Date(`${p.ate}T00:00:00Z`) },
      },
      orderBy: [{ data: 'asc' }, { controle: 'asc' }],
    });

    type Doc = { key: string; controle: string; origem: string; data: Date; pecas: Map<string, number>; preco: Map<string, number>; desc: Map<string, string> };
    const docs = new Map<string, Doc>();
    for (const l of linhas) {
      const sku = String(l.codigo || '').trim();
      const q = Number(l.qty) || 0;
      if (!sku || q <= 0) continue;
      const key = chaveDocGiga(l.ljOrigem, l.controle, l.data);
      let d = docs.get(key);
      if (!d) {
        d = { key, controle: l.controle, origem: l.ljOrigem, data: l.data, pecas: new Map(), preco: new Map(), desc: new Map() };
        docs.set(key, d);
      }
      d.pecas.set(sku, (d.pecas.get(sku) || 0) + q);
      d.preco.set(sku, (d.preco.get(sku) || 0) + (Number(l.totalPreco) || 0));
      if (l.descricao && !d.desc.has(sku)) d.desc.set(sku, l.descricao);
    }

    // Documento já coberto por nota (autorizada, ou em voo) sai da conta.
    const chaves = [...docs.keys()];
    const cobertas = new Set<string>();
    for (let i = 0; i < chaves.length; i += 500) {
      const lote = chaves.slice(i, i + 500);
      const ds: any[] = await this.prisma.nfeDoc.findMany({
        where: { shipmentIds: { hasSome: lote }, status: { in: ['authorized', 'pending', 'signed'] } } as any,
        select: { shipmentIds: true } as any,
      });
      for (const d of ds) for (const k of d.shipmentIds || []) cobertas.add(k);
    }

    // Custo unitário por código (cache), calculado só pros documentos que entram.
    const cache = new Map<string, { sku: string; ean: string; xProd: string; ncm: string; cfop: string; vUn: number }>();
    const avisos: string[] = [];
    const candidatos: Array<{ doc: Doc; valor: number }> = [];
    let soma = 0;
    let jaComNota = 0;
    let parou = false;
    const fora = { documentos: 0, pecas: 0 };
    for (const d of docs.values()) {
      if (cobertas.has(d.key)) { jaComNota++; continue; }
      if (parou) { fora.documentos++; for (const q of d.pecas.values()) fora.pecas += q; continue; }
      const novos = [...d.pecas.keys()].filter((s) => !cache.has(s));
      if (novos.length) {
        const its = await this.itensACusto(
          novos.map((s) => ({ sku: s, qty: 1, descricao: d.desc.get(s), precoFallback: (d.preco.get(s) || 0) / (d.pecas.get(s) || 1) })),
          cfop,
          avisos,
        );
        for (const it of its) cache.set(it.sku, { sku: it.sku, ean: it.ean, xProd: it.xProd, ncm: it.ncm, cfop: it.cfop, vUn: it.vUn });
      }
      let valor = 0;
      for (const [s, q] of d.pecas) valor += Math.round((cache.get(s)?.vUn || 0) * q * 100) / 100;
      const { escolhidos } = prefixoAteTeto([{ valor }], teto - soma);
      if (!escolhidos.length) { parou = true; fora.documentos++; for (const q of d.pecas.values()) fora.pecas += q; continue; }
      candidatos.push({ doc: d, valor });
      soma += valor;
    }

    const remessas: RemessaDoLote[] = candidatos.map(({ doc }) => ({
      id: doc.key,
      code: `${doc.origem}/${doc.controle}`,
      emitenteCnpj: origem.cnpj,
      destinoCnpj: destino.cnpj,
      receivedAt: doc.data,
      pecas: doc.pecas,
    }));
    const planos = planejarNotas(remessas, maxItensPorNota(process.env.NFE_LOTE_MAX_ITENS));
    const notas = planos.map((plan) => {
      const items = [...pecasDaNota(plan)].map(([sku, qty]) => {
        const c = cache.get(sku)!;
        return { ...c, qty, vProd: Math.round(c.vUn * qty * 100) / 100 };
      });
      const tempos = plan.remessas.map((r) => new Date(r.receivedAt as any).getTime());
      return {
        plan,
        items,
        valorTotal: items.reduce((s, i) => s + i.vProd, 0),
        de: new Date(Math.min(...tempos)).toISOString().slice(0, 10),
        ate: new Date(Math.max(...tempos)).toISOString().slice(0, 10),
      };
    });
    const tempos = candidatos.map((c) => new Date(c.doc.data).getTime());
    return {
      origem, destino, cfop, interestadual, notas,
      escolhidos: candidatos.length,
      soma: Math.round(notas.reduce((s, n) => s + n.valorTotal, 0) * 100) / 100,
      periodo: tempos.length
        ? { de: new Date(Math.min(...tempos)).toISOString().slice(0, 10), ate: new Date(Math.max(...tempos)).toISOString().slice(0, 10) }
        : null,
      fora,
      jaComNota,
      semCusto: avisos.filter((a) => a.includes('sem custo')).length,
      avisos,
    };
  }

  /** Numera, assina, transmite e grava a NF-e de transferência — o MESMO
   *  caminho pra nota de UMA remessa (emitForShipment) e pra nota que junta
   *  VÁRIAS (emitLote). Retorna o doc gravado e se a SEFAZ autorizou. */
  private async transmitirTransferencia(p: {
    shipmentId: string | null;
    shipmentIds: string[];
    origem: StoreFiscal;
    destino: StoreFiscal;
    items: Array<{ sku: string; ean: string; xProd: string; ncm: string; cfop: string; qty: number; vUn: number; vProd: number }>;
    valorTotal: number;
    cfop: string;
    interestadual: boolean;
    remCode: string;
    infCpl?: string;
    impostoZero?: boolean;
    modFrete?: string;
    userId?: string | null;
    serie?: string;
    startNumero?: number;
  }): Promise<{ autorizada: boolean; updated: any }> {
    const { origem, destino, items, valorTotal, cfop, interestadual } = p;
    const ambiente = origem.ambiente;
    const tpAmb = ambiente;
    const serie = p.serie || '1';
    await this.garantirContinuacao(this.digits(origem.cnpj), origem.cnpj, serie);
    // NUMERAÇÃO POR CNPJ EMITENTE (dono 29/07): T.O. e LURDS têm sequências
    // PRÓPRIAS — chavear pela loja física misturava as duas matrizes de
    // Itanhaém no mesmo contador (2332 LURDS → 2334 T.O.).
    let numero = await this.seq.next(this.digits(origem.cnpj), serie, {
      start: p.startNumero ?? this.startPadraoPara(origem.cnpj, serie),
      // herda o contador legado da loja — só quando a identidade é a DELA
      legacyKey: origem.identidadeEmprestada ? undefined : origem.storeCode,
    });
    const valorTotalCents = Math.round(valorTotal * 100);
    const cUF = CUF_BY_UF[origem.ender.uf] || origem.ender.codMunicipio.slice(0, 2);
    const natOp = 'TRANSFERENCIA DE MERC ADQ TERCEIROS';
    const endpoint = SEFAZ_SP_NFE_ENDPOINTS[tpAmb].autorizacao;

    // Registra o doc ANTES de transmitir (rastreabilidade mesmo se a SEFAZ cair).
    // `chave` nasce NULA, nunca string vazia: a coluna é @unique e no Postgres
    // dois '' COLIDEM (dois NULL, não). Entre este create e o update que grava
    // a chave real passam ~1,5s de assinatura + SEFAZ, e duas emissões de lojas
    // diferentes dentro dessa janela batiam em "Unique constraint failed on the
    // fields: (`chave`)": a SEGUNDA saía SEM NOTA, em silêncio (falha de NF-e
    // não trava o envio). Foi o LP-001413 em 14/09/2026 12:54:45 UTC, 76ms
    // depois do doc da loja 06.
    const doc = await this.prisma.nfeDoc.create({
      data: {
        shipmentId: p.shipmentId, shipmentIds: p.shipmentIds, fromStoreCode: origem.storeCode, toStoreCode: destino.storeCode,
        modelo: '55', serie, numero, cNF: '', chave: null, tpAmb, natOp, cfop, valorTotalCents,
        status: 'pending', emittedByUserId: p.userId ?? null,
      },
    });

    // AUTO-DESCOBERTA DO NÚMERO REAL (dono 24/07): a filial já emitiu notas pelo
    // GigaNFe, então nºs antigos JÁ EXISTEM na SEFAZ. Se cair num nº usado, a
    // SEFAZ rejeita com cStat 539/204 (duplicidade) — aí pulamos pro próximo e
    // tentamos de novo até autorizar. Número rejeitado por duplicidade NÃO cria
    // lacuna (ele já existia como outra nota). Limite via NFE_539_MAX_RETRY.
    const MAX_DUP_RETRY = Number(process.env.NFE_539_MAX_RETRY ?? 30);
    let res: any = null;
    let chave = '';
    let cNF = '';
    let retentouContraditoria = false;
    for (let tentativa = 0; ; tentativa++) {
      const dhEmi = this.dhEmiNow();
      cNF = crypto.randomInt(10_000_000, 99_999_999).toString();
      chave = this.buildChave({ cUF, cnpj: origem.cnpj, serie, numero, cNF, dataEmissao: this.agoraBrasilia() });
      const xml = this.buildXml({
        chave, cUF, cNF, serie, numero, dhEmi, tpAmb, natOp,
        origem, destino, interestadual, items, valorTotal, remCode: p.remCode, infCpl: p.infCpl, impostoZero: p.impostoZero,
        modFrete: p.modFrete,
      });
      const xmlMin = xml.replace(/>\s+</g, '><').trim();
      let xmlAssinado: string;
      try {
        xmlAssinado = signXmlNfeWithA1({ xml: xmlMin, pfxBase64: origem.certPfxB64, pfxPassword: origem.certPfxPass });
      } catch (e: any) {
        await this.prisma.nfeDoc.update({
          where: { id: doc.id },
          data: { status: 'error', numero, cNF, chave, erro: `Assinatura: ${e?.message || e}` },
        });
        throw new BadRequestException(`Falha ao assinar NF-e: ${e?.message || e}`);
      }
      await this.prisma.nfeDoc.update({
        where: { id: doc.id },
        data: { numero, cNF, chave, status: 'signed', xmlEnviado: xmlAssinado },
      });

      res = await transmitNfeSefazSp({
        xmlAssinado, ambiente: tpAmb,
        pfxBase64: origem.certPfxB64, pfxPassword: origem.certPfxPass,
        endpointOverride: endpoint,
      });
      const ok = res.success && (res.cStat === '100' || res.cStat === '150');
      if (ok) break;
      // REJEIÇÃO DE SOMATÓRIO que o PRÓPRIO XML desmente (13/10/2026: a NF-e
      // 214 de Suzano levou 531 de um validador antigo da SEFAZ-SP, o
      // SP_NFE_PL_008i2, com XML igual ao de dezenas autorizadas no mesmo dia
      // pelo PL009_V4). Se as somas batem, a culpa não é do XML: reenvia UMA
      // vez, mesmo número, cNF novo — rejeição não consome numeração. Soma que
      // não bate segue rejeitada como sempre (common/nfe-somatorios.ts).
      if (!retentouContraditoria && rejeicaoDeSomatorioContraditoria(res.cStat, xmlMin)) {
        retentouContraditoria = true;
        this.logger.error(
          `[nfe] ${origem.storeCode} nº ${numero}: SEFAZ devolveu ${res.cStat} "${res.xMotivo}" mas as somas do XML batem ` +
            `(validador ${verAplicDaResposta(res.xmlResposta).join(' / ') || '?'}) — reenviando uma vez com cNF novo`,
        );
        continue;
      }
      // 539/204 = número JÁ USADO no GigaNFe → avança e re-tenta o próximo.
      const duplicado = res.cStat === '539' || res.cStat === '204';
      if (duplicado && tentativa < MAX_DUP_RETRY) {
        this.logger.warn(
          `[nfe] ${origem.storeCode} nº ${numero} já existe na SEFAZ (cStat ${res.cStat}) → tentando ${numero + 1}`,
        );
        numero = await this.seq.next(this.digits(origem.cnpj), serie);
        continue;
      }
      // 778 = NCM inexistente [nItem:X] → troca o NCM ruim por um válido
      // (vestuário) e re-tenta com o MESMO número (não foi duplicidade).
      if (res.cStat === '778' && tentativa < MAX_DUP_RETRY) {
        if (this.corrigirNcmInvalido(items, res.xMotivo)) continue;
      }
      // 225 = Falha no Schema — loga o XML inteiro pra diagnóstico no Railway
      if (res.cStat === '225') this.logger.error(`[nfe] 225 schema (${chave}): ${res.xMotivo} · XML: ${xmlAssinado}`);
      break;
    }

    const autorizada = res.success && (res.cStat === '100' || res.cStat === '150');
    const updated = await this.prisma.nfeDoc.update({
      where: { id: doc.id },
      data: {
        status: autorizada ? 'authorized' : 'rejected',
        cStat: res.cStat,
        xMotivo: res.xMotivo,
        protocolo: res.protocolo ?? null,
        dhRecbto: res.dhRecbto ?? null,
        xmlAutorizado: res.xmlAutorizado ?? null,
        xmlResposta: res.xmlResposta ?? null,
        erro: autorizada ? null : res.xMotivo || res.error || 'Rejeitada',
      },
    });
    return { autorizada, updated };
  }

  /** Notas do período pro DOWNLOAD EM LOTE (ZIP do contador): AUTORIZADAS e
   *  CANCELADAS (dono 06/08 — o contador precisa das canceladas na apuração,
   *  com a prova do cancelamento junto). Rejeitada/erro fica de fora: nota que
   *  a SEFAZ nunca aceitou não é documento fiscal.
   *  De/Até em YYYY-MM-DD (fuso -03); sem datas = todas (cap 1000). */
  async listDocsParaLote(p: { de?: string; ate?: string; storeCode?: string; emitRaiz?: string }) {
    const where: any = { status: { in: ['authorized', 'cancelled'] } };
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    const faixa: any = {};
    if (p.de && iso.test(p.de)) faixa.gte = new Date(`${p.de}T00:00:00-03:00`);
    if (p.ate && iso.test(p.ate)) faixa.lte = new Date(`${p.ate}T23:59:59.999-03:00`);
    if (faixa.gte || faixa.lte) where.createdAt = faixa;
    if (p.storeCode) where.fromStoreCode = p.storeCode;
    let docs = await this.prisma.nfeDoc.findMany({ where, orderBy: { createdAt: 'asc' }, take: 1000 });
    const raiz = String(p.emitRaiz || '').replace(/\D/g, '');
    if (raiz.length === 8) {
      docs = docs.filter((d: any) => String(d.chave || '').slice(6, 14) === raiz);
    }
    return docs;
  }

  /** Documento por id (com XMLs, pra download/DANFE). */
  async getDoc(id: string) {
    const doc = await this.prisma.nfeDoc.findUnique({ where: { id } });
    if (!doc) throw new NotFoundException('NF-e não encontrada');
    return doc;
  }

  /**
   * BLOQUEIO (dono 24/07): transferência é SÓ dentro da MESMA empresa.
   * Raiz 20.104.813 (T.O. RISSUTTO) e 30.246.592 (LURDS PLUS SIZE) são CNPJs
   * de empresas DIFERENTES — origem↔destino entre elas é VENDA, não
   * transferência (CFOP 5152/6152 indevido). Kill-switch: NFE_ALLOW_INTER_EMPRESA=1.
   */
  private checarMesmaEmpresa(origem: StoreFiscal, destino: StoreFiscal) {
    // ANTES do kill-switch, e sem exceção: nota em que remetente e destinatário
    // são o MESMO CNPJ não é transferência de nada — é documento inválido.
    // Rede de segurança do bug 30/07 (destino Suzano assinava a própria nota):
    // se alguma regra futura voltar a escolher o destino, trava aqui.
    if (origem.cnpj && origem.cnpj === destino.cnpj) {
      throw new BadRequestException(
        `NF-e inválida: remetente e destinatário são o mesmo estabelecimento (CNPJ ${origem.cnpj} — ${destino.razaoSocial || destino.storeCode}). Uma transferência precisa sair de um estabelecimento e entrar em outro. Ajuste a ordem de emitentes da raiz em NFE_TRANSFER_EMITENTE_RAIZ_JSON.`,
      );
    }
    if (String(process.env.NFE_ALLOW_INTER_EMPRESA ?? '') === '1') return;
    const raizO = origem.cnpj.slice(0, 8);
    const raizD = destino.cnpj.slice(0, 8);
    if (raizO !== raizD) {
      throw new BadRequestException(
        `NF-e de transferência SÓ entre lojas da MESMA empresa. Origem (${origem.razaoSocial || raizO}) e destino (${destino.razaoSocial || raizD}) têm CNPJs de empresas diferentes — juridicamente isso é VENDA, não transferência. Emissão bloqueada.`,
      );
    }
  }

  /**
   * CANCELAMENTO de NF-e autorizada (evento 110111) — reusa a camada de evento
   * do NFC-e apontando pro host da NF-e mod 55. Prazo SEFAZ-SP: 24h após a
   * autorização (fora do prazo a SEFAZ recusa). Exige justificativa 15-255.
   */
  async cancelDoc(id: string, justificativa: string, userId?: string | null) {
    const doc = await this.prisma.nfeDoc.findUnique({ where: { id } });
    if (!doc) throw new NotFoundException('NF-e não encontrada');
    if (doc.status === 'cancelled') {
      return { ok: true, jaCancelada: true, doc: this.publicDoc(doc) };
    }
    if (doc.status !== 'authorized') {
      throw new BadRequestException('Só é possível cancelar NF-e AUTORIZADA.');
    }
    if (!doc.chave || !doc.protocolo) {
      throw new BadRequestException('NF-e sem chave/protocolo gravados — não dá pra cancelar.');
    }
    const just = String(justificativa || '').trim();
    if (just.length < 15 || just.length > 255) {
      throw new BadRequestException('Justificativa do cancelamento precisa ter entre 15 e 255 caracteres.');
    }

    // O AUTOR do evento tem que ser o EMITENTE da chave — transferência pode
    // ter sido emitida pela raiz do DESTINO (matchRaiz), não pela identidade
    // primária da loja origem. Sem isso a SEFAZ recusa com cStat 574 (29/07).
    const cnpjEmitente = String(doc.chave).slice(6, 20);
    const origem = await this.loadStoreFiscal(doc.fromStoreCode, {
      requireCert: true,
      matchRaiz: cnpjEmitente.slice(0, 8),
    });
    const amb: '1' | '2' = doc.tpAmb === '1' ? '1' : '2';
    const endpoint = SEFAZ_SP_NFE_ENDPOINTS[amb].eventos;

    const res = await cancelNfceSefazSp({
      chave: doc.chave,
      protocolo: doc.protocolo,
      justificativa: just,
      cnpj: cnpjEmitente,
      ambiente: amb,
      pfxBase64: origem.certPfxB64,
      pfxPassword: origem.certPfxPass,
      endpointOverride: endpoint,
    });

    // cStat de sucesso do evento: 135 (registrado+vinculado) ou 155 (idem c/ ressalva)
    const cancelada = res.success && (res.cStat === '135' || res.cStat === '155');
    const updated = await this.prisma.nfeDoc.update({
      where: { id },
      data: {
        status: cancelada ? 'cancelled' : doc.status,
        cStat: res.cStat,
        xMotivo: res.xMotivo,
        xmlResposta: res.xmlResposta || doc.xmlResposta,
        erro: cancelada
          ? `Cancelada${res.nProtCancelamento ? ` · prot ${res.nProtCancelamento}` : ''} · ${just}`
          : (res.error || res.xMotivo || doc.erro),
        emittedByUserId: userId || doc.emittedByUserId,
      },
    });
    if (!cancelada) {
      throw new BadRequestException(
        `SEFAZ recusou o cancelamento: cStat ${res.cStat} — ${res.xMotivo || res.error || 'erro'}`,
      );
    }
    return {
      ok: true,
      doc: this.publicDoc(updated),
      cStat: res.cStat,
      xMotivo: res.xMotivo,
      protocoloCancelamento: res.nProtCancelamento || null,
    };
  }

  /** Lista NF-e emitidas (filtro por loja/status). */
  async list(params: { storeCode?: string; status?: string; limit?: number; emitRaiz?: string }) {
    const where: any = {};
    if (params.storeCode) where.fromStoreCode = params.storeCode;
    if (params.status) where.status = params.status;
    let docs = await this.prisma.nfeDoc.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: Math.min(200, params.limit || 100),
    });
    // Filtro pelo EMITENTE (dono 29/07): a raiz do CNPJ está na CHAVE
    // (posições 6–13) — separa T.O. × LURDS × MDD mesmo quando a loja física
    // é a mesma (ex.: 01 Itanhaém emite pelas duas empresas).
    const raiz = String(params.emitRaiz || '').replace(/\D/g, '');
    if (raiz.length === 8) {
      docs = docs.filter((d: any) => String(d.chave || '').slice(6, 14) === raiz);
    }
    // EMITENTE REAL na lista (dono 29/07: "01→Anália deveria mostrar SUZANO"):
    // resolve o CNPJ da CHAVE pra loja/empresa que assinou — a loja física
    // (fromStoreCode) pode ter emitido pela identidade de outra (matchRaiz).
    const cfgs = await this.prisma.nfceConfig.findMany({
      select: { storeCode: true, cnpj: true, nfeCnpj: true, razaoSocial: true, fantasia: true },
    });
    const porCnpj = new Map<string, { storeCode: string; nome: string }>();
    for (const c of cfgs as any[]) {
      const nome = String(c.fantasia || c.razaoSocial || '').trim();
      for (const doc of [c.nfeCnpj, c.cnpj]) {
        const d14 = String(doc || '').replace(/\D/g, '');
        if (d14.length === 14 && !porCnpj.has(d14)) porCnpj.set(d14, { storeCode: c.storeCode, nome });
      }
    }
    return docs.map((d: any) => {
      const emitCnpj = String(d.chave || '').slice(6, 20);
      const cfg = emitCnpj.length === 14 ? porCnpj.get(emitCnpj) : undefined;
      return {
        ...this.publicDoc(d),
        emitCnpj: emitCnpj.length === 14 ? emitCnpj : null,
        emitStoreCode: cfg?.storeCode ?? null,
        emitNome: cfg?.nome ?? null,
      };
    });
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  private publicDoc(d: any) {
    return {
      id: d.id,
      shipmentId: d.shipmentId,
      shipmentIds: d.shipmentIds || [],
      fromStoreCode: d.fromStoreCode,
      toStoreCode: d.toStoreCode,
      modelo: d.modelo,
      serie: d.serie,
      numero: d.numero,
      chave: d.chave,
      tpAmb: d.tpAmb,
      cfop: d.cfop,
      valorTotalCents: d.valorTotalCents,
      status: d.status,
      cStat: d.cStat,
      xMotivo: d.xMotivo,
      protocolo: d.protocolo,
      createdAt: d.createdAt,
    };
  }

  /** CONTINUAÇÃO DA NUMERAÇÃO do GigaNFe (mapeado 23/07 nas pastas locais):
   *    C:\NFe_LURDS → LURDS matriz 30.246.592/0001-97: última 518 (jun/26) → 519
   *    C:\NFe_TO    → RISSUTTO matriz 20.104.813/0001-39: última 2297 (abr/26,
   *                   cStat 100 produção) → 2298
   *  CNPJ que nunca emitiu mod 55 começa em 1 (ou via POST /nfe/sequence). */
  private startPadraoPara(cnpj: string, serie: string): number | undefined {
    // Varredura 23/07 de TODAS as instalações GigaNFe locais (última nNF
    // emitida por CNPJ, série 1, mod 55):
    // Só CNPJs ATIVOS na rede (dono 23/07: não listar loja encerrada).
    // Históricos achados na varredura, se algum dia voltarem: Jundiaí
    // 30246592000278 → 8 · Búzios/RJ 20104813000724 → 103 ·
    // raiz 28.110.859: 000253 → 30, 000415 → 31.
    const CONTINUACAO_GIGANFE: Record<string, number> = {
      '30246592000197': 519,  // LURDS matriz Itanhaém-1 — última 518 (jun/26)
      '20104813000139': 2298, // RISSUTTO matriz Itanhaém-2 — última 2297 (abr/26)
    };
    return CONTINUACAO_GIGANFE[cnpj] && serie === '1' ? CONTINUACAO_GIGANFE[cnpj] : undefined;
  }

  /** Garante que a sequência NUNCA fique ABAIXO da continuação do GigaNFe —
   *  conserta sequência criada antes do mapeamento (loja 01 nasceu em 1/2).
   *  Nunca REBAIXA número. */
  private async garantirContinuacao(storeCode: string, cnpj: string, serie: string) {
    const startPadrao = this.startPadraoPara(cnpj, serie);
    if (!startPadrao) return;
    const row = await this.prisma.nfeSequence.findUnique({
      where: { storeCode_modelo_serie: { storeCode, modelo: '55', serie } },
    });
    if (row && row.proximo < startPadrao) {
      await this.seq.setProximo(storeCode, serie, startPadrao);
      this.logger.warn(
        `[nfe] sequência ${storeCode}/55/${serie} corrigida: ${row.proximo} → ${startPadrao} (continuação GigaNFe do CNPJ ${cnpj})`,
      );
    }
  }

  /** Monta os dados da nota (fiscal origem/destino + itens a custo) — usado
   *  pela EMISSÃO (requireCert) e pela PRÉVIA (sem cert, sem numeração). */
  private async buildTransferData(
    shipment: any,
    opts: { requireCert: boolean },
  ): Promise<{
    origem: StoreFiscal;
    destino: StoreFiscal;
    items: Array<{ sku: string; ean: string; xProd: string; ncm: string; cfop: string; qty: number; vUn: number; vProd: number }>;
    valorTotal: number;
    warnings: string[];
    interestadual: boolean;
    cfop: string;
  }> {
    // Carrega o DESTINO primeiro; a ORIGEM escolhe a identidade cuja RAIZ casa
    // com a do destino (Itanhaém multi-empresa emite como LURDS 30 pra loja 30).
    const destino = await this.loadStoreFiscal(shipment.toStoreCode, { requireCert: false });
    const origem = await this.loadStoreFiscal(shipment.fromStoreCode, {
      ...opts,
      matchRaiz: destino.cnpj.slice(0, 8),
      preferStoreCode: String(shipment.toStoreCode || ''),
      // O destino nunca assina a própria nota (ver loadStoreFiscal).
      excludeCnpj: destino.cnpj,
    });

    // Itens da remessa (uma linha por unidade) → agrupa por SKU.
    const rows = await this.prisma.transferOrder.findMany({
      where: { shipmentId: shipment.id, realignmentStatus: { not: 'cancelled' } },
    });
    if (!rows.length) throw new BadRequestException('Remessa sem itens pra faturar');

    /**
     * ⚠️ NOTA INCOMPLETA É PROIBIDA (04/08 — caso REM-2026-000838).
     *
     * A linha sem `codigoBipado` era PULADA em silêncio ("continue") e a nota
     * saía só com o que sobrava: caixa de 57 peças pra Moema gerou NF-e
     * AUTORIZADA com 2 itens e R$ 60,00 — documento fiscal errado, sem
     * nenhum aviso pra ninguém. Mercadoria viajando com nota menor que a
     * caixa é exatamente o tipo de passivo que não pode nascer de um
     * `continue`.
     *
     * Agora: se QUALQUER linha ficar sem código do ERP, a emissão FALHA
     * listando as peças — nota ou sai completa, ou não sai.
     */
    const semCodigo = (rows as any[]).filter((r) => !String(r.codigoBipado || '').trim());
    if (semCodigo.length) {
      const lista = semCodigo
        .slice(0, 10)
        .map((r) => `${r.refCode} ${r.cor || ''}/${r.tamanho || ''}`.trim())
        .join(', ');
      throw new BadRequestException(
        `NF-e NÃO emitida: ${semCodigo.length} de ${rows.length} peça(s) da remessa estão sem ` +
        `código do ERP e sairiam FORA da nota (${lista}${semCodigo.length > 10 ? ', …' : ''}). ` +
        `Reabra a caixa e bipe essas peças de novo — o fechamento grava o código — ou corrija o cadastro.`,
      );
    }

    const grouped = new Map<string, { sku: string; qty: number; row: any }>();
    for (const r of rows as any[]) {
      const sku = String(r.codigoBipado || '').trim();
      const g = grouped.get(sku) || { sku, qty: 0, row: r };
      g.qty += r.qtyOrigem || 1;
      grouped.set(sku, g);
    }
    if (!grouped.size) {
      throw new BadRequestException('Nenhum item com código do ERP (codigoBipado) pra faturar');
    }

    // Monta itens com custo + NCM do espelho.
    const warnings: string[] = [];
    const interestadual = origem.ender.uf !== destino.ender.uf;
    const cfop = interestadual ? '6152' : '5152';
    const items = await this.itensACusto(
      [...grouped.values()].map((g) => ({ sku: g.sku, qty: g.qty, descricao: g.row.descricao })),
      cfop,
      warnings,
    );

    const valorTotal = items.reduce((s, i) => s + i.vProd, 0);
    return { origem, destino, items, valorTotal, warnings, interestadual, cfop };
  }

  /** Itens da nota a CUSTO UNITÁRIO real + NCM/EAN do espelho — a régua de
   *  sempre da transferência, usada pela nota avulsa e pela do lote. Lê o
   *  catálogo em blocos paralelos (o lote tem centenas de SKUs). */
  private async itensACusto(
    pecas: Array<{ sku: string; qty: number; descricao?: string | null; precoFallback?: number }>,
    cfop: string,
    warnings: string[],
  ): Promise<Array<{ sku: string; ean: string; xProd: string; ncm: string; cfop: string; qty: number; vUn: number; vProd: number }>> {
    const infos = new Map<string, any>();
    const BLOCO = 15;
    for (let i = 0; i < pecas.length; i += BLOCO) {
      const bloco = pecas.slice(i, i + BLOCO);
      const r = await Promise.all(bloco.map((g) => this.catalog.getPdvProductInfo(g.sku).catch(() => null)));
      bloco.forEach((g, k) => infos.set(g.sku, r[k]));
    }
    const items: Array<{
      sku: string; ean: string; xProd: string; ncm: string; cfop: string;
      qty: number; vUn: number; vProd: number;
    }> = [];
    for (const g of pecas) {
      const info = infos.get(g.sku);
      // Valor = CUSTO UNITÁRIO real (sem fator). Fallback base/2.5 só se sem custo.
      let vUn = Number(info?.custo) || 0;
      if (vUn <= 0) {
        // Preço do cadastro; peça antiga que saiu do catálogo usa o preço
        // gravado no documento de origem (transferência do Giga).
        const alt = (Number(info?.preco) || Number(g.precoFallback) || 0) / 2.5;
        vUn = Math.round(alt * 100) / 100;
        warnings.push(`SKU ${g.sku} sem custo cadastrado — usei base÷2,5 (R$ ${vUn.toFixed(2)})`);
      }
      vUn = Math.round(vUn * 100) / 100;
      const vProd = Math.round(vUn * g.qty * 100) / 100;
      const ncm = this.normNcm(info?.ncm, g.sku, warnings);
      items.push({
        sku: g.sku,
        // GTIN do schema aceita SÓ 8/12/13/14 dígitos — EAN torto do espelho
        // (7/9/11 díg, letra, espaço) derruba o LOTE inteiro com cStat 225.
        ean: this.gtinValido((info?.ean || '').trim()),
        xProd: String(info?.descricao || g.descricao || g.sku).trim().slice(0, 120),
        ncm,
        cfop,
        qty: g.qty,
        vUn,
        vProd,
      });
    }
    return items;
  }

  /**
   * PRÉVIA da NF-e (dono 23/07): tudo que a nota vai ter — SEM consumir
   * numeração, SEM assinar, SEM transmitir e SEM exigir certificado.
   */
  async previewForShipment(shipmentId: string) {
    const shipment = await this.prisma.realignmentShipment.findUnique({
      where: { id: shipmentId },
    });
    if (!shipment) throw new NotFoundException('Remessa não encontrada');
    this.checarLojaBloqueada(shipment);

    const jaAutorizada = await this.prisma.nfeDoc.findFirst({
      where: { ...ondeNotaDasRemessas([shipmentId]), status: 'authorized' } as any,
    });

    const data = await this.buildTransferData(shipment, { requireCert: false });
    const { origem, destino } = data;

    // Espia o próximo número SEM incrementar (respeitando a continuação
    // do GigaNFe — nunca mostra número abaixo da última nota real)
    const serie = '1';
    const seqRow = await this.prisma.nfeSequence.findUnique({
      where: { storeCode_modelo_serie: { storeCode: this.digits(origem.cnpj), modelo: '55', serie } },
    });
    const startPadrao = this.startPadraoPara(origem.cnpj, serie);
    const proximoNumero = Math.max(seqRow?.proximo ?? 0, startPadrao ?? 0) || 1;

    const icmsMode = String(process.env.NFE_TRANSFER_ICMS ?? 'destacado').trim();
    const crt3 = String(origem.regime || '1') === '3';
    const interEmpresa = origem.cnpj.slice(0, 8) !== destino.cnpj.slice(0, 8);

    return {
      ok: true,
      jaEmitida: !!jaAutorizada,
      docAutorizado: jaAutorizada ? this.publicDoc(jaAutorizada) : null,
      remessa: { code: shipment.code, de: shipment.fromStoreCode, para: shipment.toStoreCode },
      emitente: { cnpj: origem.cnpj, razaoSocial: origem.razaoSocial, ie: origem.ie, uf: origem.ender.uf, ambiente: origem.ambiente, regime: origem.regime },
      destinatario: { cnpj: destino.cnpj, razaoSocial: destino.razaoSocial, ie: destino.ie, uf: destino.ender.uf },
      serie,
      proximoNumero,
      cfop: data.cfop,
      interestadual: data.interestadual,
      icms: crt3
        ? (icmsMode === 'destacado'
          ? { modo: 'destacado', descricao: `ICMS destacado (CST 00, ${data.interestadual ? '12' : '18'}%) — modelo das notas antigas do GigaNFe` }
          : { modo: 'sem', descricao: 'SEM destaque de ICMS (CST 41 — operação não tributada)' })
        : { modo: 'simples', descricao: 'Simples Nacional — CSOSN 400' },
      // A prévia é onde a loja confere ANTES de transmitir — se por algum motivo
      // o emitente voltar a cair no próprio destino, aparece aqui em vez de só
      // estourar na emissão (bug 30/07).
      mesmoEstabelecimento: origem.cnpj === destino.cnpj,
      avisoMesmoEstabelecimento:
        origem.cnpj === destino.cnpj
          ? `ATENÇÃO: remetente e destinatário são o MESMO estabelecimento (CNPJ ${origem.cnpj}). A nota não pode ser emitida assim — defina a ordem de emitentes da raiz em NFE_TRANSFER_EMITENTE_RAIZ_JSON.`
          : null,
      interEmpresa,
      avisoInterEmpresa: interEmpresa
        ? `ATENÇÃO: origem (raiz ${origem.cnpj.slice(0, 8)}) e destino (raiz ${destino.cnpj.slice(0, 8)}) são EMPRESAS DIFERENTES — juridicamente não é transferência (CFOP 5152/6152 pode ser indevido). Confirme a natureza da operação com o contador antes de emitir.`
        : null,
      items: data.items,
      valorTotal: Math.round(data.valorTotal * 100) / 100,
      warnings: data.warnings,
    };
  }

  /**
   * Devolve a identidade fiscal que ESTA loja tem da raiz pedida, ou null.
   * Uma loja pode carregar a raiz em três lugares: na identidade de NF-e
   * (nfeCnpj), na primária (cnpj) ou numa das extras. A busca antiga só olhava
   * `cnpj` — e por isso considerava inelegível loja que só tem a raiz na
   * identidade de NF-e. Identidade NUNCA se mistura (bug 24/07, Praia Grande
   * saiu com endereço da matriz): CNPJ, razão, IE e endereço saem do MESMO
   * estabelecimento.
   */
  private identidadeDaRaiz(
    cfg: any,
    raiz: string,
    podeAssinar: (cnpj: string | null | undefined) => boolean,
  ): { cnpj: string; ie: string; razaoSocial: string; fantasia: string; regime: string; endereco: any } | null {
    const daRaiz = (c: string | null | undefined) =>
      this.digits(String(c || '')).slice(0, 8) === raiz && podeAssinar(c);

    if (daRaiz(cfg.nfeCnpj)) {
      return {
        cnpj: String(cfg.nfeCnpj), ie: String(cfg.nfeIe || ''),
        razaoSocial: String(cfg.nfeRazaoSocial || ''), fantasia: String(cfg.nfeFantasia || cfg.nfeRazaoSocial || ''),
        regime: String(cfg.nfeRegime || cfg.regime || '1'), endereco: cfg.nfeEndereco,
      };
    }
    if (daRaiz(cfg.cnpj)) {
      return {
        cnpj: String(cfg.cnpj), ie: String(cfg.ie || ''),
        razaoSocial: String(cfg.razaoSocial || ''), fantasia: String(cfg.fantasia || cfg.razaoSocial || ''),
        regime: String(cfg.regime || '1'), endereco: cfg.endereco,
      };
    }
    const ex = this.parseIdentidadesExtras(cfg.nfeIdentidadesExtras).find((e: any) => daRaiz(e.cnpj));
    return ex
      ? {
          cnpj: String(ex.cnpj), ie: String(ex.ie || ''),
          razaoSocial: String(ex.razaoSocial || ''), fantasia: String(ex.fantasia || ex.razaoSocial || ''),
          regime: String(ex.regime || cfg.regime || '1'), endereco: ex.endereco,
        }
      : null;
  }

  /** A identidade tem tudo que a nota exige (CNPJ, IE, razão social, endereço)? */
  private identidadeCompleta(id: { cnpj: string; ie: string; razaoSocial: string; endereco: any }): boolean {
    const endereco = typeof id.endereco === 'string' ? id.endereco.trim() : JSON.stringify(id.endereco || {});
    return (
      this.digits(String(id.cnpj || '')).length === 14 &&
      this.digits(String(id.ie || '')).length >= 2 &&
      String(id.razaoSocial || '').trim().length >= 2 &&
      !!endereco &&
      endereco !== '{}'
    );
  }

  /**
   * ORDEM DE EMITENTE POR RAIZ (dono 30/07) — env, não hardcode:
   *   NFE_TRANSFER_EMITENTE_RAIZ_JSON = {"<raiz 8 díg>": ["<code>", "<code>"]}
   * Vale pra raiz que não tem /0001 cadastrado (MDD Cerqueira: Suzano e Anália
   * Franco). Com ["17","<anália>"], Suzano assina as notas da raiz; quando o
   * DESTINO é Suzano ele está vetado e a Anália assume — que é exatamente a
   * regra pedida, sem citar loja nenhuma dentro do código.
   */
  private emitentePreferidoDaRaiz<T extends { c: { storeCode: string } }>(raiz: string, candidatas: T[]): T | undefined {
    let mapa: Record<string, unknown>;
    try {
      mapa = JSON.parse(process.env.NFE_TRANSFER_EMITENTE_RAIZ_JSON || '{}');
    } catch {
      this.logger.warn('[nfe] NFE_TRANSFER_EMITENTE_RAIZ_JSON com JSON inválido — ignorada.');
      return undefined;
    }
    const ordem = mapa[raiz];
    if (!Array.isArray(ordem)) return undefined;
    for (const code of ordem) {
      const achou = candidatas.find((x) => x.c.storeCode === String(code));
      if (achou) return achou;
    }
    return undefined;
  }

  /**
   * IDENTIDADE FISCAL DA LOJA pra quem não vai emitir nota — hoje a etiqueta
   * dos Correios da remessa entre lojas.
   *
   * Reusa o MESMO cadastro que a NF-e usa (NfceConfig: CNPJ, razão social e o
   * endereço completo), em vez de pedir pra alguém digitar endereço de loja de
   * novo em outro lugar. `requireCert: false` porque etiqueta não assina nada.
   */
  async identidadeDaLoja(storeCode: string) {
    return this.loadStoreFiscal(storeCode, { requireCert: false, identidade: 'nfe' });
  }

  private async loadStoreFiscal(
    storeCode: string,
    opts: {
      requireCert: boolean;
      identidade?: 'nfe' | 'base';
      matchRaiz?: string;
      preferStoreCode?: string;
      /** CNPJ do destinatário — jamais pode ser escolhido como emitente. */
      excludeCnpj?: string;
    } = { requireCert: true },
  ): Promise<StoreFiscal> {
    const cfg = await this.prisma.nfceConfig.findUnique({ where: { storeCode } });
    if (!cfg) {
      throw new BadRequestException(`Loja ${storeCode} sem config fiscal (NfceConfig). Configure CNPJ/IE/endereço/certificado.`);
    }

    // IDENTIDADE DA NF-e (dono 24/07). Regra CRÍTICA (bug 24/07: Praia Grande
    // saiu com endereço da MATRIZ): CNPJ, razão social e endereço de um
    // estabelecimento NÃO se misturam. Se a NF-e sai sob um CNPJ DIFERENTE da
    // NFC-e (alinhamento de máquina de cartão), a identidade INTEIRA tem que ser
    // a da NF-e — razão/IE/endereço NÃO caem nos dados da NFC-e (é outro CNPJ).
    // Loja normal (NF-e == NFC-e) não preenche os campos nfe* e usa os principais.
    // identidade='base' (VENDA no PDV): usa SEMPRE os dados da NFC-e (mesmo
    // estabelecimento que vendeu). Só a TRANSFERÊNCIA usa a identidade própria.
    const nfeCnpjD = this.digits(String(cfg.nfeCnpj || ''));
    const baseCnpjD = this.digits(String(cfg.cnpj || ''));
    const identidadePropria =
      opts.identidade !== 'base' && nfeCnpjD.length === 14 && nfeCnpjD !== baseCnpjD;

    let cnpjSrc: string;
    let ieSrc: string;
    let razaoSrc: string;
    let fantasiaSrc: string;
    let regimeSrc: string;
    let enderecoSrc: string;
    let identidadeEmprestada = false;
    if (identidadePropria) {
      cnpjSrc = String(cfg.nfeCnpj);
      ieSrc = String(cfg.nfeIe || '');
      razaoSrc = String(cfg.nfeRazaoSocial || '');
      fantasiaSrc = String(cfg.nfeFantasia || cfg.nfeRazaoSocial || '');
      regimeSrc = String(cfg.nfeRegime || cfg.regime || '1');
      enderecoSrc = String(cfg.nfeEndereco || '');
      // Identidade da NF-e TEM que ser completa — sem herdar da NFC-e.
      const faltaNfe: string[] = [];
      if (this.digits(ieSrc).length < 2) faltaNfe.push('Inscrição Estadual');
      if (razaoSrc.trim().length < 2) faltaNfe.push('Razão Social');
      if (!enderecoSrc.trim()) faltaNfe.push('Endereço');
      if (faltaNfe.length) {
        throw new BadRequestException(
          `Loja ${storeCode}: a NF-e sai sob o CNPJ ${cnpjSrc} (diferente da NFC-e), então precisa da IDENTIDADE COMPLETA da NF-e. Faltou: ${faltaNfe.join(', ')}. Preencha em Config → NFC-e → seção "Dados da NF-e". A NF-e NÃO pode usar razão/endereço da NFC-e (é outro estabelecimento).`,
        );
      }
    } else {
      cnpjSrc = String(cfg.cnpj || '');
      ieSrc = String(cfg.ie || '');
      razaoSrc = String(cfg.razaoSocial || '');
      fantasiaSrc = String(cfg.fantasia || cfg.razaoSocial || '');
      regimeSrc = String(cfg.regime || '1');
      enderecoSrc = String(cfg.endereco || '');
    }

    // IDENTIDADE POR DESTINO (dono 24/07): loja com mais de uma empresa (ex.:
    // Itanhaém = RISSUTTO 20 + LURDS 30). Se pediram matchRaiz (a raiz do
    // DESTINO da transferência) e a identidade primária NÃO é dessa raiz,
    // procura nas EXTRAS uma cujo CNPJ seja dessa raiz — e emite por ela, pra
    // origem e destino serem a MESMA empresa (transferência de verdade).
    if (opts.matchRaiz && opts.matchRaiz.length === 8 && this.digits(cnpjSrc).slice(0, 8) !== opts.matchRaiz) {
      // NUNCA pode virar emitente: o CNPJ do próprio DESTINO da nota. Sem este
      // veto, destino que é o estabelecimento principal da raiz era escolhido
      // pra assinar a própria nota (bug 30/07: qualquer loja → Suzano saía com
      // remetente = destinatário, porque a raiz MDD não tem /0001 cadastrado e
      // a regra de recuo era "usa a config da própria loja destino").
      const vetado = this.digits(String(opts.excludeCnpj || ''));
      const podeAssinar = (c: string | null | undefined) => {
        const d = this.digits(String(c || ''));
        return d.length === 14 && (vetado.length !== 14 || d !== vetado);
      };

      const extras = this.parseIdentidadesExtras(cfg.nfeIdentidadesExtras);
      let alt: any = null;

      // VENDA pela raiz da CONTA QUE COBROU (04/10): antes de ir buscar no
      // grupo, o estabelecimento que a PRÓPRIA loja tem dessa raiz. Sorocaba e
      // Praia Grande emitem cupom pela LURDS (identidade 'base'), mas têm CNPJ
      // T.O. próprio na identidade de NF-e — é dele que a peça sai, então é ele
      // que assina a venda cobrada na conta da T.O., não a matriz de Itanhaém.
      // Só pra identidade 'base' (venda): a transferência já parte da
      // identidade de NF-e e não muda de comportamento. Identidade incompleta
      // não serve — cai pro grupo em vez de derrubar a nota.
      let ehIdentidadeDeNfeDaLoja = false;
      if (opts.identidade === 'base') {
        const propria = this.identidadeDaRaiz(cfg, opts.matchRaiz, podeAssinar);
        if (propria && this.identidadeCompleta(propria)) {
          alt = propria;
          // É a MESMA identidade (e o mesmo CNPJ) que a transferência desta loja
          // já usa — a numeração herda igual à de lá, não como empréstimo.
          ehIdentidadeDeNfeDaLoja = this.digits(String(propria.cnpj)) === nfeCnpjD;
        }
      }

      if (!alt) {
        alt =
          extras.find(
            (e) => this.digits(String(e.cnpj || '')).slice(0, 8) === opts.matchRaiz && podeAssinar(e.cnpj),
          ) || null;
      }

      // REGRA DO DONO (28/07): se a PRÓPRIA loja origem não tem identidade da
      // raiz do destino (ex.: Sorocaba raiz 20 → Limeira raiz 30), procura no
      // GRUPO INTEIRO e emite pela empresa dessa raiz (ex.: LURDS Itanhaém).
      // SÓ A NOTA muda de emitente — etiqueta/transferência física seguem iguais.
      if (!alt) {
        const todas = await this.prisma.nfceConfig.findMany({
          select: {
            storeCode: true, cnpj: true, ie: true, razaoSocial: true, fantasia: true, regime: true, endereco: true,
            nfeCnpj: true, nfeIe: true, nfeRazaoSocial: true, nfeFantasia: true, nfeRegime: true, nfeEndereco: true,
            nfeIdentidadesExtras: true,
          },
        });

        // Candidatas = lojas que TÊM alguma identidade da raiz do destino e que
        // não são o próprio destino. Olha as três origens de identidade, porque
        // a loja pode ter a raiz só na identidade de NF-e ou numa extra (a busca
        // antiga só olhava `cnpj`, e por isso ignorava lojas elegíveis).
        const candidata = (c: any) => this.identidadeDaRaiz(c, opts.matchRaiz!, podeAssinar);
        const daRaiz = todas.map((c) => ({ c, id: candidata(c) })).filter((x) => x.id);

        // ORDEM (dono 30/07). 1º a LISTA CONFIGURADA da raiz — é o que resolve
        // raiz sem /0001 (MDD: Suzano assina pra Anália, Anália assina pra
        // Suzano) sem hardcode e sem deploy. 2º matriz /0001 (regra LURDS).
        // 3º qualquer irmã — último recurso, ordem do banco.
        const escolhida =
          this.emitentePreferidoDaRaiz(opts.matchRaiz, daRaiz) ||
          daRaiz.find((x) => this.digits(String(x.id!.cnpj)).slice(8, 12) === '0001') ||
          daRaiz[0];

        if (escolhida) {
          alt = escolhida.id;
          this.logger.log(
            opts.identidade === 'base'
              ? `[nfe] venda da loja ${storeCode} → raiz ${opts.matchRaiz}: nota emitida pela identidade da loja ${escolhida.c.storeCode} (a loja não tem estabelecimento dessa raiz)`
              : `[nfe] transferência ${storeCode} → raiz ${opts.matchRaiz}: nota emitida pela identidade da loja ${escolhida.c.storeCode} (mesma raiz do destino)`,
          );
        } else if (vetado.length === 14) {
          // Só existia UM estabelecimento elegível e ele é o destino. Emitir
          // seria nota pra si mesmo — melhor travar com o motivo explícito.
          throw new BadRequestException(
            `Não há estabelecimento da raiz ${opts.matchRaiz} para assinar esta transferência: o único candidato é o próprio destino (CNPJ ${vetado}), e remetente não pode ser igual a destinatário. Cadastre outro estabelecimento da raiz ou defina a ordem em NFE_TRANSFER_EMITENTE_RAIZ_JSON.`,
          );
        }
      }

      if (alt) {
        identidadeEmprestada = !ehIdentidadeDeNfeDaLoja;
        cnpjSrc = this.digits(String(alt.cnpj || ''));
        ieSrc = this.digits(String(alt.ie || ''));
        razaoSrc = String(alt.razaoSocial || '').trim();
        fantasiaSrc = String(alt.fantasia || alt.razaoSocial || '').trim();
        regimeSrc = String(alt.regime || cfg.regime || '1');
        enderecoSrc = typeof alt.endereco === 'string' ? alt.endereco : JSON.stringify(alt.endereco || {});
        const falta: string[] = [];
        if (cnpjSrc.length !== 14) falta.push('CNPJ');
        if (ieSrc.length < 2) falta.push('IE');
        if (razaoSrc.length < 2) falta.push('Razão Social');
        if (!enderecoSrc || enderecoSrc === '{}') falta.push('Endereço');
        if (falta.length) {
          throw new BadRequestException(
            `Loja ${storeCode}: a identidade extra (raiz ${opts.matchRaiz}) pra emitir ao destino está incompleta. Faltou: ${falta.join(', ')}. Complete em Config → NFC-e → "Outras razões da loja".`,
          );
        }
      }
      // Sem extra dessa raiz → segue com a primária (o bloqueio inter-empresa avisa).
    }

    const raizNfe = this.digits(cnpjSrc).slice(0, 8);

    // CERTIFICADO POR EMPRESA: um A1 por RAIZ de CNPJ. O cert precisa bater com
    // a raiz do CNPJ que VAI EMITIR (cnpjSrc) — não com o CNPJ da NFC-e. Loja
    // com CNPJ-NFC-e de outra raiz NÃO usa o próprio cert pra NF-e.
    let certPfxB64: string | null = null;
    let certPfxPass: string | null = null;
    // 1. cert próprio, SÓ se a raiz dele (= raiz do cnpj do config) casar com a raiz da NF-e
    if (cfg.certPfxB64 && cfg.certPfxPass && this.digits(String(cfg.cnpj)).slice(0, 8) === raizNfe) {
      certPfxB64 = cfg.certPfxB64 as string;
      certPfxPass = cfg.certPfxPass as string;
    }
    // 2. senão, herda o A1 da MATRIZ (/0001) da raiz da NF-e (qualquer irmã com cert)
    if ((!certPfxB64 || !certPfxPass) && raizNfe.length === 8) {
      const irmas = await this.prisma.nfceConfig.findMany({
        where: { certPfxB64: { not: null }, certPfxPass: { not: null }, cnpj: { not: null } },
        select: { storeCode: true, cnpj: true, certPfxB64: true, certPfxPass: true },
      });
      const daRaiz = irmas.filter((c) => this.digits(String(c.cnpj)).slice(0, 8) === raizNfe);
      const doadora =
        daRaiz.find((c) => this.digits(String(c.cnpj)).slice(8, 12) === '0001') || daRaiz[0];
      if (doadora) {
        certPfxB64 = doadora.certPfxB64 as string;
        certPfxPass = doadora.certPfxPass as string;
        this.logger?.log?.(
          `[nfe] loja ${storeCode} usando certificado da loja ${doadora.storeCode} (matriz da raiz ${raizNfe})`,
        );
      }
    }

    const faltando: string[] = [];
    if (!cnpjSrc) faltando.push('CNPJ');
    if (!ieSrc) faltando.push('IE');
    if (opts.requireCert && (!certPfxB64 || !certPfxPass)) faltando.push('certificado A1 (nem próprio, nem da matriz da mesma raiz de CNPJ)');
    if (!enderecoSrc) faltando.push('endereço');
    if (faltando.length) {
      throw new BadRequestException(`Loja ${storeCode} sem ${faltando.join(', ')} na config fiscal da NF-e`);
    }
    let ender: any;
    try {
      ender = JSON.parse(enderecoSrc);
    } catch {
      throw new BadRequestException(`Endereço fiscal da NF-e da loja ${storeCode} inválido (JSON)`);
    }
    if (!ender?.codMunicipio) {
      throw new BadRequestException(`Loja ${storeCode} sem codMunicipio (IBGE) no endereço fiscal da NF-e`);
    }
    // PRÉ-VALIDAÇÃO dos padrões do schema — erro aqui rejeitava o LOTE com
    // cStat 225 genérico e queimava número (23/07: CEP de Itanhaém com 9
    // dígitos "117466694" rejeitou 2298–2304). Agora a PRÉVIA já acusa o
    // campo errado em português, antes de numerar/assinar.
    const problemas: string[] = [];
    const cnpjD = this.digits(cnpjSrc);
    if (cnpjD.length !== 14) problemas.push(`CNPJ "${cnpjSrc}" inválido (precisa de 14 dígitos)`);
    const ieD = this.digits(ieSrc);
    if (ieD.length < 2 || ieD.length > 14) problemas.push(`IE "${ieSrc}" inválida (2–14 dígitos)`);
    const cepD = this.digits(String(ender.cep || ''));
    if (cepD.length !== 8) problemas.push(`CEP "${ender.cep}" inválido (precisa de 8 dígitos — está com ${cepD.length})`);
    if (!/^\d{7}$/.test(String(ender.codMunicipio).trim())) {
      problemas.push(`código IBGE do município "${ender.codMunicipio}" inválido (7 dígitos)`);
    }
    if (problemas.length) {
      throw new BadRequestException(
        `Config fiscal da NF-e da loja ${storeCode} com dados inválidos: ${problemas.join(' · ')}. Corrija no cadastro fiscal e tente de novo.`,
      );
    }
    return {
      storeCode,
      cnpj: this.digits(cnpjSrc),
      ie: this.digits(ieSrc),
      razaoSocial: razaoSrc.trim(),
      fantasia: fantasiaSrc.trim(),
      identidadeEmprestada,
      uf: (cfg.uf || ender.uf || 'SP').toUpperCase(),
      ambiente: (cfg.ambiente === '1' ? '1' : '2') as '1' | '2',
      regime: regimeSrc,
      certPfxB64: certPfxB64 as string,
      certPfxPass: certPfxPass as string,
      ender: {
        logradouro: String(ender.logradouro || '').trim(),
        numero: String(ender.numero || 'S/N').trim(),
        complemento: ender.complemento ? String(ender.complemento).trim() : undefined,
        bairro: String(ender.bairro || '').trim(),
        municipio: String(ender.municipio || '').trim(),
        cep: this.digits(String(ender.cep || '')),
        uf: String(ender.uf || cfg.uf || 'SP').toUpperCase(),
        codMunicipio: String(ender.codMunicipio).trim(),
        fone: ender.fone ? this.digits(String(ender.fone)) : undefined,
      },
    };
  }

  private digits(s: string): string {
    return String(s || '').replace(/\D/g, '');
  }

  /** Lê o JSON de identidades fiscais extras da loja (multi-empresa). */
  private parseIdentidadesExtras(raw: any): Array<{
    cnpj?: string; ie?: string; razaoSocial?: string; fantasia?: string; regime?: string; endereco?: any;
  }> {
    if (!raw) return [];
    try {
      const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  /** Lojas fora da NF-e por enquanto (dono 23/07: Sorocaba tem CNPJ errado na
   *  config fiscal — consumiu numeração da LURDS matriz). Ajuste via env
   *  NFE_LOJAS_BLOQUEADAS (lista separada por vírgula; vazio = nenhuma). */
  private checarLojaBloqueada(shipment: { fromStoreCode: string; toStoreCode: string }) {
    // Dono 24/07: liberar emissão de TODAS as unidades (default vazio). O
    // bloqueio por loja fica só como válvula manual via NFE_LOJAS_BLOQUEADAS.
    const bloqueadas = String(process.env.NFE_LOJAS_BLOQUEADAS ?? '')
      .split(',').map((s) => s.trim()).filter(Boolean);
    for (const code of [shipment.fromStoreCode, shipment.toStoreCode]) {
      if (bloqueadas.includes(String(code))) {
        throw new BadRequestException(
          `Loja ${code} está FORA da NF-e por enquanto (config fiscal em revisão — CNPJ). Corrija o cadastro fiscal e remova da env NFE_LOJAS_BLOQUEADAS.`,
        );
      }
    }
  }

  /** cEAN/cEANTrib: pattern do XSD é "SEM GTIN" ou 8/12/13/14 dígitos. */
  private gtinValido(ean: string): string {
    return /^(\d{8}|\d{12,14})$/.test(ean) ? ean : 'SEM GTIN';
  }

  private normNcm(ncm: any, sku: string, warnings: string[]): string {
    const n = this.digits(String(ncm || ''));
    if (n.length === 8) return n;
    warnings.push(`SKU ${sku} sem NCM válido — usei ${NfeTransferService.NCM_FALLBACK} (vestuário) provisório`);
    return NfeTransferService.NCM_FALLBACK;
  }

  // NCM de vestuário genérico e VÁLIDO na tabela oficial — fallback quando o
  // cadastro tem NCM inexistente. 6217.90.00 = "outras partes/acessórios de
  // vestuário". Como é transferência a custo (CSOSN 400, imposto zero), o NCM
  // exato não muda tributação — só precisa EXISTIR pra SEFAZ aceitar.
  private static readonly NCM_FALLBACK = '62179000';

  /**
   * cStat 778 (NCM inexistente [nItem:X]): troca o NCM ruim do item apontado —
   * e de TODOS os itens com o MESMO NCM errado — pelo fallback válido, pra a
   * emissão auto-corrigir e re-tentar. Retorna true se corrigiu algo.
   */
  private corrigirNcmInvalido(
    items: Array<{ ncm: string; sku: string }>,
    xMotivo: string | undefined,
  ): boolean {
    const m = String(xMotivo || '').match(/nItem:\s*(\d+)/i);
    if (!m) return false;
    const idx = parseInt(m[1], 10) - 1;
    if (idx < 0 || idx >= items.length) return false;
    const ruim = items[idx].ncm;
    if (!ruim || ruim === NfeTransferService.NCM_FALLBACK) return false; // já é o fallback
    let n = 0;
    for (const it of items) {
      if (it.ncm === ruim) { it.ncm = NfeTransferService.NCM_FALLBACK; n++; }
    }
    this.logger.warn(
      `[nfe] NCM inexistente "${ruim}" corrigido pra ${NfeTransferService.NCM_FALLBACK} em ${n} item(ns) → re-tentando`,
    );
    return n > 0;
  }

  /**
   * "Agora" em Brasília, como Date cujos campos UTC já são a hora local.
   *
   * Existe porque a chave de acesso e a `dhEmi` PRECISAM sair da mesma data.
   * O servidor roda em UTC: às 21h de Brasília o UTC já virou o dia seguinte, e
   * no último dia do mês vira o MÊS seguinte. Quem lê `new Date()` cru pega
   * agosto enquanto a `dhEmi` diz julho — e a SEFAZ rejeita com cStat 502
   * ("Campo Id não corresponde à concatenação dos campos").
   *
   * Aconteceu em produção em 31/07/2026 22:49, na NF-e de transferência.
   * Só quebra no último dia do mês depois das 21h: nos outros dias o UTC muda o
   * dia mas não o mês, e o AAMM da chave continua batendo.
   *
   * Leia os campos com getUTC* — nunca com getMonth()/getFullYear(), que
   * dependem do fuso do servidor.
   */
  private agoraBrasilia(): Date {
    return new Date(Date.now() - 3 * 60 * 60 * 1000);
  }

  private dhEmiNow(): string {
    // ISO com offset -03:00 (Brasília sem DST). SEFAZ 4.00 rejeita 'Z'.
    return this.agoraBrasilia().toISOString().slice(0, 19) + '-03:00';
  }

  private calcDV(chave43: string): string {
    const pesos = [2, 3, 4, 5, 6, 7, 8, 9];
    let soma = 0;
    for (let i = chave43.length - 1, p = 0; i >= 0; i--, p = (p + 1) % pesos.length) {
      soma += parseInt(chave43[i], 10) * pesos[p];
    }
    const resto = soma % 11;
    const dv = resto < 2 ? 0 : 11 - resto;
    return String(dv);
  }

  private buildChave(input: {
    cUF: string; cnpj: string; serie: string; numero: number; cNF: string; dataEmissao: Date;
  }): string {
    // getUTC*, não getMonth(): `dataEmissao` vem de `agoraBrasilia()`, cujos
    // campos UTC já são a hora de Brasília. Ler em fuso local devolveria o mês
    // do servidor (UTC) e a chave sairia divergente da dhEmi.
    const aamm =
      String(input.dataEmissao.getUTCFullYear()).slice(-2) +
      String(input.dataEmissao.getUTCMonth() + 1).padStart(2, '0');
    const semDv =
      input.cUF.padStart(2, '0') +
      aamm +
      input.cnpj.padStart(14, '0') +
      '55' +
      String(input.serie).padStart(3, '0') +
      String(input.numero).padStart(9, '0') +
      '1' + // tpEmis normal
      input.cNF.padStart(8, '0');
    return semDv + this.calcDV(semDv);
  }

  private money(v: number): string {
    return (Math.round(v * 100) / 100).toFixed(2);
  }

  /** vUnCom/vUnTrib aceitam ate 10 casas (TDec_1110). Usa a precisao toda
   *  quando o valor nao fecha em 2 casas — e o que faz qCom x vUnCom bater
   *  com o vProd liquido (ex.: 79,95 / 2 pecas = 39,975). */
  private moneyUn(v: number): string {
    const n = Number(v) || 0;
    if (Math.abs(Math.round(n * 100) / 100 - n) < 1e-9) return n.toFixed(2);
    return n.toFixed(10).replace(/0+$/, '');
  }

  private buildEnder(e: StoreFiscal['ender']): string {
    return (
      `<xLgr>${this.esc(e.logradouro)}</xLgr>` +
      `<nro>${this.esc(e.numero)}</nro>` +
      (e.complemento ? `<xCpl>${this.esc(e.complemento)}</xCpl>` : '') +
      `<xBairro>${this.esc(e.bairro)}</xBairro>` +
      `<cMun>${e.codMunicipio}</cMun>` +
      `<xMun>${this.esc(e.municipio)}</xMun>` +
      `<UF>${e.uf}</UF>` +
      `<CEP>${e.cep}</CEP>` +
      `<cPais>1058</cPais><xPais>BRASIL</xPais>` +
      (e.fone ? `<fone>${e.fone}</fone>` : '')
    );
  }

  private esc(s: string): string {
    // O TString da SEFAZ so aceita U+0020..U+00FF — travessao (—), aspas
    // curvas e afins derrubam a nota com 225 (mesmo bug do cupom, 31/07:
    // "FRETE — ENVIO"). Translitera o que tem equivalente e joga fora o resto.
    const TRANSLITERA: Record<string, string> = {
      '–': '-', '—': '-', '―': '-',
      '‘': "'", '’': "'", '‚': "'",
      '“': '"', '”': '"', '„': '"',
      '…': '...', '•': '-', ' ': ' ', '™': 'TM',
    };
    const dentroDoCharset = Array.from(String(s || ''))
      .map((c) => {
        if (TRANSLITERA[c] !== undefined) return TRANSLITERA[c];
        const code = c.charCodeAt(0);
        if (code < 32 || code === 127) return '';
        if (code > 0xff) return ' ';
        return c;
      })
      .join('')
      .replace(/ {2,}/g, ' ')
      // TString não aceita espaço no começo nem no fim: " VILA PONTAL" no
      // bairro do cadastro derrubou a NF-e 1048 (LP-002533, 30/11) com 225.
      .trim();
    return dentroDoCharset
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /** Descrição do item NA NOTA (dono 29/07): só a PRIMEIRA palavra — "BLUSA"
   *  em vez de "BLUSA FEMININA MANGA CURTA...". A SEFAZ aceita (campo livre
   *  1-120); a identificação fina segue no cProd/cEAN + NCM. Kill-switch:
   *  NFE_XPROD=completo volta ao texto inteiro. */
  private xProdNota(desc: string): string {
    if (String(process.env.NFE_XPROD || '').trim() === 'completo') {
      return String(desc || 'MERCADORIA');
    }
    return (String(desc || '').trim().split(/\s+/)[0] || 'MERCADORIA').slice(0, 120);
  }

  /** Alíquotas PIS/COFINS do Lucro Presumido (cumulativo) — destaque exigido
   *  pelo contador (29/07): PIS 0,65% e COFINS 3% sobre o valor do item. */
  private aliqPisCofins() {
    return {
      pPIS: Number(process.env.NFE_ALIQ_PIS ?? 0.65),
      pCOFINS: Number(process.env.NFE_ALIQ_COFINS ?? 3.0),
    };
  }

  /** Reforma Tributária (NT 2025.002): grupo IBS/CBS da NF-e — MESMO molde do
   *  NFC-e (validado em produção). CRT 3 desde 2026; alíquotas de teste da LC
   *  214/2025 (IBS UF 0,10 + Mun 0,00 + CBS 0,90), POR FORA — não somam no
   *  vNF. Kill-switch: NFE_IBSCBS=0. */
  private ibscbsCfg(crt3: boolean) {
    return {
      on: crt3 && process.env.NFE_IBSCBS !== '0',
      pIBSUF: Number(process.env.NFE_ALIQ_IBSUF ?? 0.10),
      pIBSMun: Number(process.env.NFE_ALIQ_IBSMUN ?? 0.0),
      pCBS: Number(process.env.NFE_ALIQ_CBS ?? 0.90),
      cst: String(process.env.NFE_IBSCBS_CST || '000'),
      cClassTrib: String(process.env.NFE_IBSCBS_CCLASSTRIB || '000001'),
    };
  }

  private ibscbsItem(cfg: ReturnType<NfeTransferService['ibscbsCfg']>, vBC: number) {
    if (!cfg.on) return { xml: '', vIBSUF: 0, vIBSMun: 0, vCBS: 0 };
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const vIBSUF = r2(vBC * (cfg.pIBSUF / 100));
    const vIBSMun = r2(vBC * (cfg.pIBSMun / 100));
    const vCBS = r2(vBC * (cfg.pCBS / 100));
    const xml =
      `<IBSCBS><CST>${cfg.cst}</CST><cClassTrib>${cfg.cClassTrib}</cClassTrib>` +
      `<gIBSCBS><vBC>${vBC.toFixed(2)}</vBC>` +
      `<gIBSUF><pIBSUF>${cfg.pIBSUF.toFixed(4)}</pIBSUF><vIBSUF>${vIBSUF.toFixed(2)}</vIBSUF></gIBSUF>` +
      `<gIBSMun><pIBSMun>${cfg.pIBSMun.toFixed(4)}</pIBSMun><vIBSMun>${vIBSMun.toFixed(2)}</vIBSMun></gIBSMun>` +
      `<vIBS>${(vIBSUF + vIBSMun).toFixed(2)}</vIBS>` +
      `<gCBS><pCBS>${cfg.pCBS.toFixed(4)}</pCBS><vCBS>${vCBS.toFixed(2)}</vCBS></gCBS>` +
      `</gIBSCBS></IBSCBS>`;
    return { xml, vIBSUF, vIBSMun, vCBS };
  }

  private ibscbsTot(
    cfg: ReturnType<NfeTransferService['ibscbsCfg']>,
    t: { vBC: number; vIBSUF: number; vIBSMun: number; vCBS: number },
    vNF: string,
  ) {
    if (!cfg.on) return '';
    return (
      `<IBSCBSTot><vBCIBSCBS>${t.vBC.toFixed(2)}</vBCIBSCBS>` +
      `<gIBS><gIBSUF><vDif>0.00</vDif><vDevTrib>0.00</vDevTrib><vIBSUF>${t.vIBSUF.toFixed(2)}</vIBSUF></gIBSUF>` +
      `<gIBSMun><vDif>0.00</vDif><vDevTrib>0.00</vDevTrib><vIBSMun>${t.vIBSMun.toFixed(2)}</vIBSMun></gIBSMun>` +
      `<vIBS>${(t.vIBSUF + t.vIBSMun).toFixed(2)}</vIBS><vCredPres>0.00</vCredPres><vCredPresCondSus>0.00</vCredPresCondSus></gIBS>` +
      `<gCBS><vDif>0.00</vDif><vDevTrib>0.00</vDevTrib><vCBS>${t.vCBS.toFixed(2)}</vCBS><vCredPres>0.00</vCredPres><vCredPresCondSus>0.00</vCredPresCondSus></gCBS>` +
      `</IBSCBSTot><vNFTot>${vNF}</vNFTot>`
    );
  }

  /** Regra do transporte da remessa (dono 29/07): escolhido na tela
   *  (transportMode) ou automático — até 10 peças → Correios; acima → próprio. */
  private transporteDaRemessa(shipment: any, items: Array<{ qty: number }>): 'correios' | 'proprio' {
    const m = String(shipment?.transportMode || '');
    if (m === 'correios' || m === 'proprio') return m as any;
    const pecas = items.reduce((s, it) => s + (Number(it.qty) || 0), 0);
    return pecas <= 10 ? 'correios' : 'proprio';
  }

  private buildXml(p: {
    chave: string; cUF: string; cNF: string; serie: string; numero: number;
    dhEmi: string; tpAmb: '1' | '2'; natOp: string;
    origem: StoreFiscal; destino: StoreFiscal; interestadual: boolean;
    items: Array<{ sku: string; ean: string; xProd: string; ncm: string; cfop: string; qty: number; vUn: number; vProd: number }>;
    valorTotal: number; remCode: string;
    /** Override do modFrete (regra do transporte da remessa: correios → '9'). */
    modFrete?: string;
    /** Texto da informação complementar (a nota do LOTE cita as remessas). */
    infCpl?: string;
    /** TRANSFERÊNCIA SEM IMPOSTO (ordem do dono, 28/11/2026, notas do lote):
     *  ICMS CST 90 + cBenef SP099000 (remessa entre estabelecimentos do mesmo
     *  titular) e PIS/COFINS zerados (CST 49) — mesmo no Lucro Presumido, que
     *  na nota avulsa destaca ICMS 18% + PIS 0,65% + COFINS 3% (contador 29/07). */
    impostoZero?: boolean;
  }): string {
    const homolog = p.tpAmb === '2';
    const destNome = homolog ? HOMOLOG_FRASE : (p.destino.razaoSocial || 'DESTINATARIO');
    const idDest = p.interestadual ? '2' : '1';

    const ide =
      `<ide>` +
      `<cUF>${p.cUF}</cUF>` +
      `<cNF>${p.cNF.padStart(8, '0')}</cNF>` +
      `<natOp>${this.esc(p.natOp)}</natOp>` +
      `<mod>55</mod>` +
      `<serie>${p.serie}</serie>` +
      `<nNF>${p.numero}</nNF>` +
      `<dhEmi>${p.dhEmi}</dhEmi>` +
      `<dhSaiEnt>${p.dhEmi}</dhSaiEnt>` +
      `<tpNF>1</tpNF>` +
      `<idDest>${idDest}</idDest>` +
      `<cMunFG>${p.origem.ender.codMunicipio}</cMunFG>` +
      `<tpImp>1</tpImp>` +
      `<tpEmis>1</tpEmis>` +
      `<cDV>${p.chave.slice(-1)}</cDV>` +
      `<tpAmb>${p.tpAmb}</tpAmb>` +
      `<finNFe>1</finNFe>` +
      `<indFinal>0</indFinal>` +
      `<indPres>0</indPres>` +
      `<procEmi>0</procEmi>` +
      `<verProc>FlowOps-NFe-1.0</verProc>` +
      `</ide>`;

    const emit =
      `<emit>` +
      `<CNPJ>${p.origem.cnpj}</CNPJ>` +
      `<xNome>${this.esc(p.origem.razaoSocial)}</xNome>` +
      (p.origem.fantasia ? `<xFant>${this.esc(p.origem.fantasia)}</xFant>` : '') +
      `<enderEmit>${this.buildEnder(p.origem.ender)}</enderEmit>` +
      `<IE>${p.origem.ie}</IE>` +
      `<CRT>${p.origem.regime || '1'}</CRT>` +
      `</emit>`;

    const dest =
      `<dest>` +
      `<CNPJ>${p.destino.cnpj}</CNPJ>` +
      `<xNome>${this.esc(destNome)}</xNome>` +
      `<enderDest>${this.buildEnder(p.destino.ender)}</enderDest>` +
      `<indIEDest>1</indIEDest>` +
      `<IE>${p.destino.ie}</IE>` +
      `</dest>`;

    // Contador autorizado a baixar o XML — presente em TODAS as notas reais
    // do GigaNFe (mapeado em C:\NFe_LURDS, 23/07). Override via env.
    const autXmlCnpj = String(process.env.NFE_AUTXML_CNPJ ?? '11145597000189').replace(/\D/g, '');
    const autXML = autXmlCnpj ? `<autXML><CNPJ>${autXmlCnpj}</CNPJ></autXML>` : '';

    // ICMS DA TRANSFERÊNCIA (dono 23/07: "transferência não pode gerar
    // imposto") — NFE_TRANSFER_ICMS:
    //   'sem' (DEFAULT): CST 41 (não tributada) — sem destaque, totais zerados
    //   'destacado': ICMS00 CST 00 (18% interna / 12% interestadual) — modelo
    //     das notas antigas do GigaNFe (nº 518). Confirmar com o contador.
    //   CRT 1 (Simples): CSOSN 400 sempre.
    // LUCRO PRESUMIDO (contador 29/07): DESTACAR ICMS 18% (transferência de
    // crédito — Anexo XI Port. SRE 41/2023), PIS 0,65% e COFINS 3%.
    // Kill-switch do destaque: NFE_TRANSFER_ICMS=sem (volta CST 90 + cBenef).
    const crt3 = String(p.origem.regime || '1') === '3';
    const icmsDestacado =
      crt3 && !p.impostoZero && String(process.env.NFE_TRANSFER_ICMS ?? 'destacado').trim() === 'destacado';
    const pisCofinsDestacado = crt3 && !p.impostoZero;
    const aliqInterna = Number(process.env.NFE_ICMS_ALIQ_INTERNA ?? 18);
    const aliqInter = Number(process.env.NFE_ICMS_ALIQ_INTERESTADUAL ?? 12);
    const { pPIS, pCOFINS } = this.aliqPisCofins();
    // IBS/CBS SÓ NAS VENDAS (contador 29/07): transferência entre mesmo
    // titular NÃO leva o grupo (é zero) — as notas 2332/2334 autorizaram sem
    // ele. Grupo desligado aqui; a VENDA (buildVendaXml) continua com ele.
    const ib = this.ibscbsCfg(false);

    // cBenef (SEFAZ-SP exige com CST 40/41 desde 04/2026 — cStat 930 sem ele;
    // "SEM CBENEF" foi DESATIVADO em 01/07/2026 → cStat 946). Vai no <prod>,
    // entre NCM e CFOP. Default SP099000 = "Remessas de mercadorias entre
    // estabelecimentos do mesmo titular" (Tabela cBenef SP v2026-06-26;
    // observar Anexo XI da Portaria SRE 41/2023). Override: NFE_CBENEF_TRANSFERENCIA.
    const cBenefTransf = String(process.env.NFE_CBENEF_TRANSFERENCIA ?? 'SP099000').trim();
    const usaCBenef = crt3 && !icmsDestacado && cBenefTransf !== '0';

    let totBC = 0;
    let totICMS = 0;
    let totPIS = 0;
    let totCOFINS = 0;
    const ibTot = { vBC: 0, vIBSUF: 0, vIBSMun: 0, vCBS: 0 };
    const det = p.items
      .map((it, idx) => {
        const xProd = homolog ? HOMOLOG_FRASE : this.xProdNota(it.xProd);
        const prod =
          `<prod>` +
          `<cProd>${this.esc(it.sku)}</cProd>` +
          `<cEAN>${it.ean}</cEAN>` +
          `<xProd>${this.esc(xProd)}</xProd>` +
          `<NCM>${it.ncm}</NCM>` +
          (usaCBenef ? `<cBenef>${this.esc(cBenefTransf)}</cBenef>` : '') +
          `<CFOP>${it.cfop}</CFOP>` +
          `<uCom>UN</uCom>` +
          `<qCom>${it.qty.toFixed(4)}</qCom>` +
          `<vUnCom>${this.money(it.vUn)}</vUnCom>` +
          `<vProd>${this.money(it.vProd)}</vProd>` +
          `<cEANTrib>${it.ean}</cEANTrib>` +
          `<uTrib>UN</uTrib>` +
          `<qTrib>${it.qty.toFixed(4)}</qTrib>` +
          `<vUnTrib>${this.money(it.vUn)}</vUnTrib>` +
          `<indTot>1</indTot>` +
          `</prod>`;
        let icms: string;
        if (icmsDestacado) {
          const interestadual = String(it.cfop).startsWith('6');
          const pIcms = interestadual ? aliqInter : aliqInterna;
          const vBC = Math.round(it.vProd * 100) / 100;
          const vIcms = Math.round(vBC * pIcms) / 100;
          totBC += vBC;
          totICMS += vIcms;
          icms =
            `<ICMS><ICMS00><orig>0</orig><CST>00</CST><modBC>3</modBC>` +
            `<vBC>${this.money(vBC)}</vBC><pICMS>${pIcms.toFixed(4)}</pICMS><vICMS>${this.money(vIcms)}</vICMS>` +
            `</ICMS00></ICMS>`;
        } else if (crt3) {
          // Transferência SEM destaque: CST 90 + cBenef SP099000. A tabela
          // cBenef de SP (v2026-06-26) só aceita o código de "remessas entre
          // estabelecimentos do mesmo titular" com CST 90 — com CST 41 a SEFAZ
          // rejeitava com cStat 931 (incompatível com CST e UF).
          icms = `<ICMS><ICMS90><orig>0</orig><CST>90</CST></ICMS90></ICMS>`;
        } else {
          icms = `<ICMS><ICMSSN102><orig>0</orig><CSOSN>400</CSOSN></ICMSSN102></ICMS>`;
        }
        // Presumido: PIS 0,65% e COFINS 3% destacados sobre o item (contador 29/07)
        const vBCItem = Math.round(it.vProd * 100) / 100;
        const vPisItem = pisCofinsDestacado ? Math.round(vBCItem * pPIS) / 100 : 0;
        const vCofItem = pisCofinsDestacado ? Math.round(vBCItem * pCOFINS) / 100 : 0;
        totPIS += vPisItem;
        totCOFINS += vCofItem;
        // Sem destaque: Simples usa CST 99; Presumido sem imposto (lote) usa 49
        // ("outras operações de saída" — transferência não é receita).
        const cstZero = crt3 ? '49' : '99';
        const pisCofins = pisCofinsDestacado
          ? `<PIS><PISAliq><CST>01</CST><vBC>${this.money(vBCItem)}</vBC><pPIS>${pPIS.toFixed(4)}</pPIS><vPIS>${this.money(vPisItem)}</vPIS></PISAliq></PIS>` +
            `<COFINS><COFINSAliq><CST>01</CST><vBC>${this.money(vBCItem)}</vBC><pCOFINS>${pCOFINS.toFixed(4)}</pCOFINS><vCOFINS>${this.money(vCofItem)}</vCOFINS></COFINSAliq></COFINS>`
          : `<PIS><PISOutr><CST>${cstZero}</CST><vBC>0.00</vBC><pPIS>0.0000</pPIS><vPIS>0.00</vPIS></PISOutr></PIS>` +
            `<COFINS><COFINSOutr><CST>${cstZero}</CST><vBC>0.00</vBC><pCOFINS>0.0000</pCOFINS><vCOFINS>0.00</vCOFINS></COFINSOutr></COFINS>`;
        const ibi = this.ibscbsItem(ib, vBCItem);
        if (ib.on) {
          ibTot.vBC += vBCItem;
          ibTot.vIBSUF += ibi.vIBSUF;
          ibTot.vIBSMun += ibi.vIBSMun;
          ibTot.vCBS += ibi.vCBS;
        }
        const imposto =
          `<imposto>` +
          icms +
          `<IPI><cEnq>999</cEnq><IPITrib><CST>99</CST><vBC>0.00</vBC><pIPI>0.0000</pIPI><vIPI>0.00</vIPI></IPITrib></IPI>` +
          pisCofins +
          ibi.xml +
          `</imposto>`;
        // vItem (grupo VB, NT 2025.002): OBRIGATÓRIO junto do IBSCBS — sem
        // ele o lote caía com cStat 225 "Falha no Schema XML" (29/07).
        const vItemTag = ib.on ? `<vItem>${vBCItem.toFixed(2)}</vItem>` : '';
        return `<det nItem="${idx + 1}">${prod}${imposto}${vItemTag}</det>`;
      })
      .join('');

    const vTot = this.money(p.valorTotal);
    const total =
      `<total><ICMSTot>` +
      `<vBC>${this.money(totBC)}</vBC><vICMS>${this.money(totICMS)}</vICMS><vICMSDeson>0.00</vICMSDeson>` +
      `<vFCP>0.00</vFCP><vBCST>0.00</vBCST><vST>0.00</vST><vFCPST>0.00</vFCPST><vFCPSTRet>0.00</vFCPSTRet>` +
      `<vProd>${vTot}</vProd>` +
      `<vFrete>0.00</vFrete><vSeg>0.00</vSeg><vDesc>0.00</vDesc><vII>0.00</vII>` +
      `<vIPI>0.00</vIPI><vIPIDevol>0.00</vIPIDevol><vPIS>${this.money(totPIS)}</vPIS><vCOFINS>${this.money(totCOFINS)}</vCOFINS>` +
      `<vOutro>0.00</vOutro><vNF>${vTot}</vNF>` +
      `</ICMSTot>${this.ibscbsTot(ib, ibTot, vTot)}</total>`;

    // TRANSPORTE PRÓPRIO por conta do remetente (modFrete=3, "veículo próprio"
    // — dono 24/07) + VOLUME(S). Peso TOTAL = nº peças × 0,25 kg. Nº de volumes
    // = 1 a cada 40 peças (dono 24/07: 40→1, 80→2, 120→3). Envs:
    // NFE_MODFRETE, NFE_PESO_POR_PECA_KG, NFE_PECAS_POR_VOLUME.
    const totalPecas = p.items.reduce((s, it) => s + (Number(it.qty) || 0), 0);
    const pesoPorPeca = Number(process.env.NFE_PESO_POR_PECA_KG ?? 0.25) || 0.25;
    const pecasPorVol = Number(process.env.NFE_PECAS_POR_VOLUME ?? 40) || 40;
    const pesoKg = (totalPecas * pesoPorPeca).toFixed(3);
    const qVol = Math.max(1, Math.ceil(totalPecas / pecasPorVol));
    const modFrete = String(p.modFrete || process.env.NFE_MODFRETE || '3').trim();
    const transp =
      `<transp><modFrete>${modFrete}</modFrete>` +
      `<vol><qVol>${qVol}</qVol><esp>VOLUME</esp><pesoL>${pesoKg}</pesoL><pesoB>${pesoKg}</pesoB></vol>` +
      `</transp>`;
    // Transferência não tem pagamento → tPag 90 (sem pagamento), vPag 0.
    const pag = `<pag><detPag><tPag>90</tPag><vPag>0.00</vPag></detPag></pag>`;
    const infAdic = `<infAdic><infCpl>${this.esc(p.infCpl || `Transferencia de mercadoria - Remessa ${p.remCode}`)}</infCpl></infAdic>`;

    const infNFe =
      `<infNFe versao="4.00" Id="NFe${p.chave}">` +
      ide + emit + dest + autXML + det + total + transp + pag + infAdic +
      `</infNFe>`;

    return `<?xml version="1.0" encoding="UTF-8"?><NFe xmlns="http://www.portalfiscal.inf.br/nfe">${infNFe}</NFe>`;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // NF-e de VENDA no PDV (mod 55) — CASO EXTREMO: a cliente precisa da nota
  // grande no lugar do cupom (dono 24/07). NUNCA os dois. Identidade = a MESMA
  // da NFC-e (mesmo estabelecimento vendeu). Valores a PREÇO DE VENDA.
  // ══════════════════════════════════════════════════════════════════════════
  async emitVendaForSale(
    saleId: string,
    opts: {
      userId?: string | null;
      customer?: {
        cpfCnpj?: string; nome?: string; endereco?: string; numero?: string;
        bairro?: string; cidade?: string; uf?: string; cep?: string; codMunicipio?: string;
      };
    } = {},
  ) {
    const sale: any = await (this.prisma as any).pdvSale.findUnique({
      where: { id: saleId },
      include: { items: true, payments: { select: { method: true } } },
    });
    if (!sale) throw new NotFoundException('Venda não encontrada');
    if (sale.status !== 'finalized') throw new BadRequestException('A venda precisa estar finalizada.');

    const linkId = `venda:${saleId}`;
    const ja = await this.prisma.nfeDoc.findFirst({ where: { shipmentId: linkId, status: 'authorized' } });
    if (ja) return { ok: true, jaEmitida: true, doc: this.publicDoc(ja) };

    // Destinatário (obrigatório na mod 55) — request tem prioridade, cai no snapshot da venda.
    const c = opts.customer || {};
    const cpfCnpj = this.digits(c.cpfCnpj || sale.customerCpf || '');
    const nome = String(c.nome || sale.customerName || '').trim();
    const endereco = String(c.endereco || sale.customerEndereco || '').trim();
    const custNumero = String(c.numero || sale.customerNumero || 'S/N').trim();
    const bairro = String(c.bairro || sale.customerBairro || '').trim();
    const cidade = String(c.cidade || sale.customerCidade || '').trim();
    const uf = String(c.uf || sale.customerUf || '').trim().toUpperCase().slice(0, 2);
    const cep = this.digits(c.cep || sale.customerCep || '');
    const codMun = this.digits(c.codMunicipio || '');
    const faltam: string[] = [];
    if (cpfCnpj.length !== 11 && cpfCnpj.length !== 14) faltam.push('CPF/CNPJ');
    if (nome.length < 2) faltam.push('nome');
    if (!endereco) faltam.push('logradouro');
    if (!bairro) faltam.push('bairro');
    if (!cidade) faltam.push('cidade');
    if (uf.length !== 2) faltam.push('UF');
    if (cep.length !== 8) faltam.push('CEP');
    if (codMun.length !== 7) faltam.push('código IBGE do município (vem do CEP)');
    if (faltam.length) throw new BadRequestException(`Dados da cliente incompletos pra NF-e: ${faltam.join(', ')}.`);

    // Identidade fiscal = a da NFC-e (mesmo CNPJ que vendeu). NÃO usa nfe* de transferência.
    // EXCEÇÃO — VENDA ONLINE paga em conta de gateway (dono 04/10): a nota sai
    // pela empresa TITULAR da conta que recebeu, não pela loja. É por aqui que
    // a loja emite a nota da retirada sem endereço cadastrado (a automática
    // não consegue) — e ela tem que cair no mesmo CNPJ da automática.
    const ehVendaOnline = ((sale.payments || []) as any[]).some((p) => String(p?.method || '') === 'venda_online');
    const conta = ehVendaOnline ? await contaQueCobrouAVenda(this.prisma, saleId) : null;
    const origem = await this.loadStoreFiscal(sale.storeCode, {
      requireCert: true,
      identidade: 'base',
      matchRaiz: conta?.raiz,
    });
    if (conta) {
      this.logger.log(
        `[nfe] nota grande da venda online ${saleId}: emitente ${origem.cnpj} (conta que cobrou: raiz ${conta.raiz}, cobrança da loja ${conta.lojaDaCobranca})`,
      );
    }
    const tpAmb = origem.ambiente;
    const serie = '1';

    // GUARD "NUNCA OS 2": se a venda tem NFC-e autorizada, cancela — só dentro
    // dos 30 min que a SEFAZ permite. Fora do prazo, ABORTA (evita duplicidade).
    if (sale.nfceStatus === 'authorized' && sale.nfceChave && sale.nfceProtocolo) {
      const emitidaEm = sale.nfceAutorizadaEm ? new Date(sale.nfceAutorizadaEm).getTime() : 0;
      const min = emitidaEm ? (Date.now() - emitidaEm) / 60000 : 999;
      if (min > 30) {
        throw new BadRequestException('O cupom (NFC-e) desta venda já passou dos 30 min pra cancelar na SEFAZ. Não dá pra emitir a NF-e sem duplicar — fale com o contador.');
      }
      // Quem cancela o cupom é quem EMITIU o cupom — a identidade de NFC-e da
      // loja. Quando a nota sai pela empresa da conta (acima), `origem` é
      // OUTRO CNPJ, com outro certificado: cancelar com ele seria recusado.
      const doCupom = conta
        ? await this.loadStoreFiscal(sale.storeCode, { requireCert: true, identidade: 'base' })
        : origem;
      const canc = await cancelNfceSefazSp({
        chave: sale.nfceChave, protocolo: sale.nfceProtocolo,
        justificativa: 'Substituicao do cupom fiscal por NF-e a pedido do cliente',
        cnpj: doCupom.cnpj, ambiente: tpAmb,
        pfxBase64: doCupom.certPfxB64, pfxPassword: doCupom.certPfxPass,
      });
      const okc = canc.success && (canc.cStat === '135' || canc.cStat === '155');
      if (!okc) {
        throw new BadRequestException(`Não cancelei o cupom pra emitir a NF-e (cStat ${canc.cStat}: ${canc.xMotivo || canc.error}). Abortado pra não duplicar.`);
      }
      await (this.prisma as any).pdvSale.update({
        where: { id: saleId },
        data: { nfceStatus: 'cancelled', nfceCanceladaEm: new Date(), nfceCancelamentoMotivo: 'Substituida por NF-e (nota grande)' },
      });
    }

    // Itens a PREÇO DE VENDA (não custo).
    // CFOP pela regra central do contador (28/07): cliente de venda direta não
    // tem IE cadastrada → interestadual vira 6108 (consumidor final + DIFAL).
    const interestadual = origem.ender.uf !== uf;
    const { cfop, natOp: natOpRegra } = cfopVenda(origem.ender.uf, uf, false);
    // FRETE vai no campo vFrete da nota (dono 31/07), NAO como linha de
    // produto — na NF-e mod 55 o campo existe pra isso. So o CUPOM (mod 65)
    // mantem a linha, porque a NFC-e PROIBE frete destacado (modFrete=9
    // obrigatorio no schema da 65).
    const ehFrete = (it: any) => String(it.ref || it.sku || '').trim().toUpperCase() === 'FRETE';
    const vFrete = Math.round(
      (sale.items as any[]).filter(ehFrete).reduce((s2, it) => s2 + (Number(it.total) || 0), 0) * 100,
    ) / 100;
    const itensProduto = (sale.items as any[]).filter((it) => !ehFrete(it));
    if (!itensProduto.length) throw new BadRequestException('Venda sem itens de produto (só frete) — nada a faturar na NF-e.');
    const items = itensProduto.map((it) => ({
      sku: String(it.sku || '').trim(),
      ean: this.gtinValido(String(it.ean || '').trim()),
      xProd: String(it.descricao || it.sku).trim().slice(0, 120),
      ncm: this.normNcm(it.ncm, it.sku, []),
      cfop, qty: it.qty || 1,
      // vUn LIQUIDO (total/qty), NAO o precoUnit cheio (rejeicao 31/07:
      // "Valor do Produto difere do produto Valor Unitario ... e Quantidade"):
      // item com desconto tinha vUnCom=159,90 e vProd=79,95 — a SEFAZ exige
      // vProd = qCom x vUnCom. A unidade fica em precisao alta (ate 10 casas
      // no vUnCom, moneyUn) pra fechar mesmo quando total/qty nao e exato.
      vUn: (Number(it.total) || 0) / (it.qty || 1),
      vProd: Math.round((it.total || 0) * 100) / 100,
    }));
    const valorTotal = items.reduce((s, i) => s + i.vProd, 0);

    await this.garantirContinuacao(this.digits(origem.cnpj), origem.cnpj, serie);
    let numero = await this.seq.next(this.digits(origem.cnpj), serie, { start: this.startPadraoPara(origem.cnpj, serie), legacyKey: origem.identidadeEmprestada ? undefined : origem.storeCode });
    const cUF = CUF_BY_UF[origem.ender.uf] || origem.ender.codMunicipio.slice(0, 2);
    const natOp = natOpRegra;
    const dest = { cpfCnpj, nome, endereco, numero: custNumero, bairro, cidade, uf, cep, codMun };

    // `chave` NULA (nunca ''): a coluna é @unique e dois '' colidem no Postgres,
    // derrubando a segunda emissão simultânea. Comentário longo no emitTransfer.
    const doc = await this.prisma.nfeDoc.create({
      data: {
        shipmentId: linkId, fromStoreCode: sale.storeCode, toStoreCode: sale.storeCode,
        modelo: '55', serie, numero, cNF: '', chave: null, tpAmb, natOp, cfop,
        valorTotalCents: Math.round((valorTotal + vFrete) * 100), status: 'pending',
        emittedByUserId: opts.userId ?? null,
      },
    });

    const MAX = Number(process.env.NFE_539_MAX_RETRY ?? 30);
    let res: any = null;
    let chave = '';
    let cNF = '';
    let retentouContraditoria = false;
    for (let t = 0; ; t++) {
      const dhEmi = this.dhEmiNow();
      cNF = crypto.randomInt(10_000_000, 99_999_999).toString();
      chave = this.buildChave({ cUF, cnpj: origem.cnpj, serie, numero, cNF, dataEmissao: this.agoraBrasilia() });
      const xml = this.buildVendaXml({ chave, cUF, cNF, serie, numero, dhEmi, tpAmb, natOp, cfop, origem, dest, interestadual, items, valorTotal, vFrete, saleRef: String(sale.id).slice(0, 8) });
      const xmlMin = xml.replace(/>\s+</g, '><').trim();
      let xmlAssinado: string;
      try {
        xmlAssinado = signXmlNfeWithA1({ xml: xmlMin, pfxBase64: origem.certPfxB64, pfxPassword: origem.certPfxPass });
      } catch (e: any) {
        await this.prisma.nfeDoc.update({ where: { id: doc.id }, data: { status: 'error', numero, cNF, chave, erro: `Assinatura: ${e?.message || e}` } });
        throw new BadRequestException(`Falha ao assinar NF-e: ${e?.message || e}`);
      }
      await this.prisma.nfeDoc.update({ where: { id: doc.id }, data: { numero, cNF, chave, status: 'signed', xmlEnviado: xmlAssinado } });
      res = await transmitNfeSefazSp({ xmlAssinado, ambiente: tpAmb, pfxBase64: origem.certPfxB64, pfxPassword: origem.certPfxPass, endpointOverride: SEFAZ_SP_NFE_ENDPOINTS[tpAmb].autorizacao });
      const okk = res.success && (res.cStat === '100' || res.cStat === '150');
      if (okk) break;
      // Rejeição de somatório desmentida pelo XML → UMA retentativa com cNF
      // novo (caso NF-e 214 de Suzano, 13/10/2026 — comentário no emitTransfer).
      if (!retentouContraditoria && rejeicaoDeSomatorioContraditoria(res.cStat, xmlMin)) {
        retentouContraditoria = true;
        this.logger.error(
          `[nfe] ${origem.storeCode} nº ${numero}: SEFAZ devolveu ${res.cStat} "${res.xMotivo}" mas as somas do XML batem ` +
            `(validador ${verAplicDaResposta(res.xmlResposta).join(' / ') || '?'}) — reenviando uma vez com cNF novo`,
        );
        continue;
      }
      if ((res.cStat === '539' || res.cStat === '204') && t < MAX) { numero = await this.seq.next(this.digits(origem.cnpj), serie); continue; }
      if (res.cStat === '778' && t < MAX && this.corrigirNcmInvalido(items, res.xMotivo)) continue;
      // 225 = Falha no Schema — loga o XML inteiro pra diagnóstico no Railway
      if (res.cStat === '225') this.logger.error(`[nfe] 225 schema (${chave}): ${res.xMotivo} · XML: ${xmlAssinado}`);
      break;
    }
    const autorizada = res.success && (res.cStat === '100' || res.cStat === '150');
    const updated = await this.prisma.nfeDoc.update({
      where: { id: doc.id },
      data: {
        status: autorizada ? 'authorized' : 'rejected', cStat: res.cStat, xMotivo: res.xMotivo,
        protocolo: res.protocolo ?? null, dhRecbto: res.dhRecbto ?? null,
        xmlAutorizado: res.xmlAutorizado ?? null, xmlResposta: res.xmlResposta ?? null,
        erro: autorizada ? null : res.xMotivo || res.error || 'Rejeitada',
      },
    });
    if (autorizada) {
      // A tela de notas mostra o status do CUPOM — sem isso a linha seguia
      // "REJEITADA" com a NF-e já autorizada (caso real 31/07, nota 19 de
      // Suzano). 'substituida_nfe' vira o selo "NF-e EMITIDA" na lista.
      await (this.prisma as any).pdvSale.update({
        where: { id: saleId },
        data: {
          nfceStatus: 'substituida_nfe',
          nfceMotivo: `NF-e ${numero} (nota grande) autorizada no lugar do cupom`,
        },
      }).catch(() => null);
    }
    return { ok: autorizada, doc: this.publicDoc(updated), cStat: res.cStat, xMotivo: res.xMotivo };
  }

  /**
   * NF-e de VENDA pro ENVIO (pick-order do "Gerar envio" — live/site).
   * Mesmo motor da "nota grande" do PDV, mas alimentado pelos dados do envio:
   * remetente = loja (identidade da NFC-e), destinatário = cliente, CFOP pela
   * regra central do contador (5102/6102/6108 + DIFAL automático).
   * Idempotente por pick (linkId `envio:<pickId>`). `ambienteOverride='2'`
   * força homologação na fase de validação.
   */
  async emitVendaForEnvio(input: {
    pickOrderId: string;
    storeCode: string;
    dest: { cpfCnpj: string; nome: string; endereco: string; numero: string; bairro: string; cidade: string; uf: string; cep: string; codMun: string };
    items: Array<{ sku?: string; ean?: string; descricao: string; ncm?: string; qty: number; vUn: number }>;
    /**
     * FRETE cobrado da cliente — sai no campo `vFrete` da nota, NUNCA como
     * linha de produto (na mod 55 o campo existe pra isso; mesma regra da
     * nota grande do PDV, dono 31/07). Pedido dividido: só a 1ª nota leva.
     */
    vFrete?: number;
    /**
     * DESCONTO concedido à cliente (cupom, PIX) na parcela desta nota — sai no
     * campo `vDesc`, rateado entre os itens. Pedido dividido: já vem rateado
     * pela loja (ver montarDadosNfeEnvio).
     */
    vDesc?: number;
    ambienteOverride?: '1' | '2';
    /** Emitir pela identidade DESSA raiz de CNPJ (ex.: site = LURDS matriz), buscada na config da loja/grupo. */
    emitirPorRaiz?: string;
    /**
     * VENDA SEM CARD (04/10): motoboy fechado na própria vendedora não tem
     * pick-order — a nota se amarra à VENDA do PDV (`venda:<saleId>`, a mesma
     * chave da "nota grande"), e a venda ganha o selo "NF-e emitida" pra o
     * caixa não emitir cupom por cima. Com `saleId`, `pickOrderId` é ignorado.
     */
    saleId?: string;
  }) {
    const saleId = String(input.saleId || '').trim();
    const linkId = saleId ? `venda:${saleId}` : `envio:${input.pickOrderId}`;

    const d = input.dest;
    const cpfCnpj = this.digits(d.cpfCnpj || '');
    const faltam: string[] = [];
    if (cpfCnpj.length !== 11 && cpfCnpj.length !== 14) faltam.push('CPF/CNPJ');
    if (!String(d.nome || '').trim()) faltam.push('nome');
    if (!String(d.endereco || '').trim()) faltam.push('logradouro');
    if (this.digits(d.cep).length !== 8) faltam.push('CEP');
    if (this.digits(d.codMun).length !== 7) faltam.push('código IBGE do município');
    if (d.uf?.length !== 2) faltam.push('UF');
    if (faltam.length) throw new BadRequestException(`Dados da cliente incompletos pra NF-e do envio: ${faltam.join(', ')}.`);

    const origem = await this.loadStoreFiscal(input.storeCode, {
      requireCert: true,
      identidade: 'base',
      // Venda do SITE: a nota sai pela empresa do site (LURDS matriz) — a
      // identidade da raiz pedida é buscada na loja e no grupo (mesma máquina
      // da transferência). Etiqueta/separação NÃO mudam.
      matchRaiz: input.emitirPorRaiz && input.emitirPorRaiz.length === 8 ? input.emitirPorRaiz : undefined,
    });
    const tpAmb = input.ambienteOverride || origem.ambiente;

    // Idempotência POR AMBIENTE: nota de homologação do mesmo pick NÃO conta
    // quando a emissão agora é produção (senão o teste de homolog "grudava"
    // pra sempre no envio — visto 28/07).
    const ja = await this.prisma.nfeDoc.findFirst({ where: { shipmentId: linkId, status: 'authorized', tpAmb } });
    if (ja) return { ok: true, jaEmitida: true, doc: this.publicDoc(ja) };

    const serie = '1';
    const interestadual = origem.ender.uf !== d.uf;
    // Cliente de envio não tem IE cadastrada → árvore do contador decide (6108 interestadual)
    const { cfop, natOp } = cfopVenda(origem.ender.uf, d.uf, false);

    const items = input.items.map((it) => ({
      sku: String(it.sku || 'ITEM').trim().slice(0, 60),
      ean: this.gtinValido(String(it.ean || '').trim()),
      xProd: String(it.descricao || it.sku || 'Vestuário').trim().slice(0, 120),
      ncm: this.normNcm(it.ncm, String(it.sku || ''), []),
      cfop,
      qty: it.qty || 1,
      vUn: Math.round((it.vUn || 0) * 100) / 100,
      vProd: Math.round((it.qty || 1) * (it.vUn || 0) * 100) / 100,
    }));
    const valorTotal = items.reduce((s, i) => s + i.vProd, 0);
    if (valorTotal <= 0) throw new BadRequestException('NF-e do envio sem valor (itens zerados).');
    const vFrete = Math.max(0, Math.round((Number(input.vFrete) || 0) * 100) / 100);
    // Desconto nunca pode passar da mercadoria (nota com vNF negativo é rejeitada).
    const vDesc = Math.min(
      valorTotal,
      Math.max(0, Math.round((Number(input.vDesc) || 0) * 100) / 100),
    );

    await this.garantirContinuacao(this.digits(origem.cnpj), origem.cnpj, serie);
    let numero = await this.seq.next(this.digits(origem.cnpj), serie, { start: this.startPadraoPara(origem.cnpj, serie), legacyKey: origem.identidadeEmprestada ? undefined : origem.storeCode });
    const cUF = CUF_BY_UF[origem.ender.uf] || origem.ender.codMunicipio.slice(0, 2);
    const dest = { cpfCnpj, nome: d.nome, endereco: d.endereco, numero: d.numero || 'S/N', bairro: d.bairro || 'CENTRO', cidade: d.cidade, uf: d.uf, cep: this.digits(d.cep), codMun: this.digits(d.codMun) };

    // `chave` NULA (nunca ''): a coluna é @unique e dois '' colidem no Postgres,
    // derrubando a segunda emissão simultânea. Comentário longo no emitTransfer.
    const doc = await this.prisma.nfeDoc.create({
      data: {
        shipmentId: linkId, fromStoreCode: input.storeCode, toStoreCode: input.storeCode,
        modelo: '55', serie, numero, cNF: '', chave: null, tpAmb, natOp, cfop,
        valorTotalCents: Math.round((valorTotal - vDesc + vFrete) * 100), status: 'pending',
      },
    });

    const MAX = Number(process.env.NFE_539_MAX_RETRY ?? 30);
    let res: any = null;
    let chave = '';
    let cNF = '';
    let retentouContraditoria = false;
    for (let t = 0; ; t++) {
      const dhEmi = this.dhEmiNow();
      cNF = crypto.randomInt(10_000_000, 99_999_999).toString();
      chave = this.buildChave({ cUF, cnpj: origem.cnpj, serie, numero, cNF, dataEmissao: this.agoraBrasilia() });
      const xml = this.buildVendaXml({ chave, cUF, cNF, serie, numero, dhEmi, tpAmb, natOp, cfop, origem, dest, interestadual, items, valorTotal, vFrete, vDesc, saleRef: saleId ? String(saleId).slice(0, 8) : `envio ${String(input.pickOrderId).slice(0, 8)}` });
      const xmlMin = xml.replace(/>\s+</g, '><').trim();
      let xmlAssinado: string;
      try {
        xmlAssinado = signXmlNfeWithA1({ xml: xmlMin, pfxBase64: origem.certPfxB64, pfxPassword: origem.certPfxPass });
      } catch (e: any) {
        await this.prisma.nfeDoc.update({ where: { id: doc.id }, data: { status: 'error', numero, cNF, chave, erro: `Assinatura: ${e?.message || e}` } });
        throw new BadRequestException(`Falha ao assinar NF-e do envio: ${e?.message || e}`);
      }
      await this.prisma.nfeDoc.update({ where: { id: doc.id }, data: { numero, cNF, chave, status: 'signed', xmlEnviado: xmlAssinado } });
      res = await transmitNfeSefazSp({ xmlAssinado, ambiente: tpAmb, pfxBase64: origem.certPfxB64, pfxPassword: origem.certPfxPass, endpointOverride: SEFAZ_SP_NFE_ENDPOINTS[tpAmb].autorizacao });
      const okk = res.success && (res.cStat === '100' || res.cStat === '150');
      if (okk) break;
      // Rejeição de somatório desmentida pelo XML → UMA retentativa com cNF
      // novo (caso NF-e 214 de Suzano, 13/10/2026 — comentário no emitTransfer).
      if (!retentouContraditoria && rejeicaoDeSomatorioContraditoria(res.cStat, xmlMin)) {
        retentouContraditoria = true;
        this.logger.error(
          `[nfe] ${origem.storeCode} nº ${numero}: SEFAZ devolveu ${res.cStat} "${res.xMotivo}" mas as somas do XML batem ` +
            `(validador ${verAplicDaResposta(res.xmlResposta).join(' / ') || '?'}) — reenviando uma vez com cNF novo`,
        );
        continue;
      }
      if ((res.cStat === '539' || res.cStat === '204') && t < MAX) { numero = await this.seq.next(this.digits(origem.cnpj), serie); continue; }
      if (res.cStat === '778' && t < MAX && this.corrigirNcmInvalido(items, res.xMotivo)) continue;
      // 225 = Falha no Schema — loga o XML inteiro pra diagnóstico no Railway
      if (res.cStat === '225') this.logger.error(`[nfe] 225 schema (${chave}): ${res.xMotivo} · XML: ${xmlAssinado}`);
      break;
    }
    const autorizada = res.success && (res.cStat === '100' || res.cStat === '150');
    const updated = await this.prisma.nfeDoc.update({
      where: { id: doc.id },
      data: {
        status: autorizada ? 'authorized' : 'rejected', cStat: res.cStat, xMotivo: res.xMotivo,
        protocolo: res.protocolo ?? null, dhRecbto: res.dhRecbto ?? null,
        xmlAutorizado: res.xmlAutorizado ?? null, xmlResposta: res.xmlResposta ?? null,
        erro: autorizada ? null : res.xMotivo || res.error || 'Rejeitada',
      },
    });
    if (autorizada && saleId) {
      // Mesmo selo da "nota grande": a lista de vendas mostra "NF-e EMITIDA" e
      // ninguém emite cupom por cima de uma venda que já tem nota.
      await (this.prisma as any).pdvSale.update({
        where: { id: saleId },
        data: {
          nfceStatus: 'substituida_nfe',
          nfceMotivo: `NF-e ${numero} da venda online autorizada (CNPJ ${origem.cnpj})`,
        },
      }).catch(() => null);
    }
    return { ok: autorizada, doc: this.publicDoc(updated), cStat: res.cStat, xMotivo: res.xMotivo, emitente: { cnpj: origem.cnpj, razaoSocial: origem.razaoSocial } };
  }

  /** NF-e autorizada de uma VENDA (modal da nota grande checa antes de pedir os dados). */
  async findVendaDoc(saleId: string) {
    const doc = await this.prisma.nfeDoc.findFirst({
      where: { shipmentId: `venda:${saleId}`, status: 'authorized' },
      orderBy: { createdAt: 'desc' } as any,
    });
    return { jaEmitida: !!doc, doc: doc ? this.publicDoc(doc) : null };
  }

  /** Última NF-e de envio de um pick-order (Reimprimir DANFE na loja). */
  async findEnvioDoc(pickOrderId: string) {
    return this.prisma.nfeDoc.findFirst({
      where: { shipmentId: `envio:${pickOrderId}` },
      orderBy: { createdAt: 'desc' },
      select: { id: true, status: true, cStat: true, xMotivo: true, chave: true, tpAmb: true, numero: true },
    });
  }

  /**
   * Base tributável do item: SÓ a mercadoria (dono 15/08). O frete cobrado da
   * cliente não entra e o desconto concedido sai da base — imposto não incide
   * sobre nenhum dos dois.
   */
  private baseTributavel(vProd: number, vDesc: number): number {
    return Math.max(0, Math.round((vProd - (vDesc || 0)) * 100) / 100);
  }

  private buildVendaXml(p: {
    chave: string; cUF: string; cNF: string; serie: string; numero: number;
    dhEmi: string; tpAmb: '1' | '2'; natOp: string; cfop: string;
    origem: StoreFiscal;
    dest: { cpfCnpj: string; nome: string; endereco: string; numero: string; bairro: string; cidade: string; uf: string; cep: string; codMun: string };
    interestadual: boolean;
    /** IE do destinatário quando CONTRIBUINTE (CFOP 6102) — sem ela, consumidor final (indIEDest 9 + DIFAL). */
    destIE?: string;
    items: Array<{ sku: string; ean: string; xProd: string; ncm: string; cfop: string; qty: number; vUn: number; vProd: number }>;
    valorTotal: number; saleRef: string;
    /** Frete cobrado da cliente — sai no vFrete (item 1 + ICMSTot), nunca como linha. */
    vFrete?: number;
    /**
     * Desconto concedido (cupom, PIX) — sai no campo `vDesc`, rateado entre os
     * itens, NUNCA embutido no preço unitário (dono 15/08). Sem isso a nota
     * saía pelo valor CHEIO: o LP-000025 pagou R$ 152,30 e a NF-e 24 foi
     * emitida com R$ 159,79.
     */
    vDesc?: number;
  }): string {
    const homolog = p.tpAmb === '2';
    const destNome = homolog ? HOMOLOG_FRASE : (p.dest.nome || 'CONSUMIDOR');
    const idDest = p.interestadual ? '2' : '1';
    const crt3 = String(p.origem.regime || '1') === '3';

    const ide =
      `<ide><cUF>${p.cUF}</cUF><cNF>${p.cNF.padStart(8, '0')}</cNF><natOp>${this.esc(p.natOp)}</natOp>` +
      `<mod>55</mod><serie>${p.serie}</serie><nNF>${p.numero}</nNF><dhEmi>${p.dhEmi}</dhEmi><dhSaiEnt>${p.dhEmi}</dhSaiEnt>` +
      `<tpNF>1</tpNF><idDest>${idDest}</idDest><cMunFG>${p.origem.ender.codMunicipio}</cMunFG><tpImp>1</tpImp>` +
      `<tpEmis>1</tpEmis><cDV>${p.chave.slice(-1)}</cDV><tpAmb>${p.tpAmb}</tpAmb><finNFe>1</finNFe>` +
      `<indFinal>1</indFinal><indPres>1</indPres><procEmi>0</procEmi><verProc>FlowOps-NFe-1.0</verProc></ide>`;

    const emit =
      `<emit><CNPJ>${p.origem.cnpj}</CNPJ><xNome>${this.esc(p.origem.razaoSocial)}</xNome>` +
      (p.origem.fantasia ? `<xFant>${this.esc(p.origem.fantasia)}</xFant>` : '') +
      `<enderEmit>${this.buildEnder(p.origem.ender)}</enderEmit><IE>${p.origem.ie}</IE><CRT>${p.origem.regime || '1'}</CRT></emit>`;

    const isCnpj = p.dest.cpfCnpj.length === 14;
    const docTag = isCnpj ? `<CNPJ>${p.dest.cpfCnpj}</CNPJ>` : `<CPF>${p.dest.cpfCnpj}</CPF>`;
    const enderDest =
      `<enderDest><xLgr>${this.esc(p.dest.endereco)}</xLgr><nro>${this.esc(p.dest.numero || 'S/N')}</nro>` +
      `<xBairro>${this.esc(p.dest.bairro)}</xBairro><cMun>${p.dest.codMun}</cMun><xMun>${this.esc(p.dest.cidade)}</xMun>` +
      `<UF>${p.dest.uf}</UF><CEP>${p.dest.cep}</CEP><cPais>1058</cPais><xPais>BRASIL</xPais></enderDest>`;
    const destIE = String(p.destIE || '').replace(/\D/g, '');
    const dest = `<dest>${docTag}<xNome>${this.esc(destNome)}</xNome>${enderDest}<indIEDest>${destIE ? '1' : '9'}</indIEDest>${destIE ? `<IE>${destIE}</IE>` : ''}</dest>`;

    const autXmlCnpj = String(process.env.NFE_AUTXML_CNPJ ?? '11145597000189').replace(/\D/g, '');
    const autXML = autXmlCnpj ? `<autXML><CNPJ>${autXmlCnpj}</CNPJ></autXML>` : '';

    const aliqInterna = Number(process.env.NFE_ICMS_ALIQ_INTERNA ?? 18);
    // Interestadual por UF DESTINO (tabela do contador): 7% N/NE/CO+ES · 12% S/SE
    const aliqInter = p.interestadual ? aliqInterSaidaSP(p.dest.uf) : 0;
    // DIFAL (EC 87/15): interestadual pra CONSUMIDOR FINAL não contribuinte
    // (CFOP 6108) → 100% da diferença pro estado destino + FCP quando houver.
    const temDifal = crt3 && p.interestadual && !destIE;
    const pIcmsUfDest = temDifal ? aliqInternaUF(p.dest.uf) : 0;
    const pFcpDest = temDifal ? fcpUF(p.dest.uf) : 0;
    // Presumido (contador 29/07): PIS 0,65 + COFINS 3 destacados + grupo IBS/CBS
    const { pPIS, pCOFINS } = this.aliqPisCofins();
    const ib = this.ibscbsCfg(crt3);
    let totBC = 0;
    let totICMS = 0;
    let totIcmsUfDest = 0;
    let totFcpUfDest = 0;
    let totPIS = 0;
    let totCOFINS = 0;
    const ibTot = { vBC: 0, vIBSUF: 0, vIBSMun: 0, vCBS: 0 };
    const freteNota = Math.round((p.vFrete || 0) * 100) / 100;
    /**
     * RATEIO DO DESCONTO entre os itens, em CENTAVOS inteiros. A SEFAZ exige
     * que a soma dos vDesc de item bata com o vDesc do ICMSTot; dividir em
     * float deixa sobra de centavo e derruba a nota. Proporcional ao vProd,
     * com o resto no ÚLTIMO item — e nunca maior que o próprio item.
     */
    const itensCents = p.items.map((it) => Math.round(it.vProd * 100));
    const somaProdCents = itensCents.reduce((s, c) => s + c, 0);
    const descAlvoCents = Math.min(
      Math.max(0, Math.round((p.vDesc || 0) * 100)),
      Math.max(0, somaProdCents),
    );
    const descCents: number[] = [];
    let jaRateado = 0;
    for (let i = 0; i < itensCents.length; i++) {
      if (descAlvoCents <= 0 || somaProdCents <= 0) { descCents.push(0); continue; }
      const bruto = i === itensCents.length - 1
        ? descAlvoCents - jaRateado
        : Math.round((itensCents[i] * descAlvoCents) / somaProdCents);
      const c = Math.max(0, Math.min(bruto, itensCents[i]));
      descCents.push(c);
      jaRateado += c;
    }
    // Total REAL rateado (o clamp por item pode comer centavo) — é ele que vai
    // pro ICMSTot e pro vNF, senão a conta da nota não fecha.
    const descNota = descCents.reduce((s, c) => s + c, 0) / 100;
    const det = p.items
      .map((it, idx) => {
        const xProd = homolog ? HOMOLOG_FRASE : this.xProdNota(it.xProd);
        // O rateio do frete e todo no PRIMEIRO item (a soma dos vFrete de
        // item tem que bater com o do ICMSTot — num item so, bate sempre).
        const freteItem = idx === 0 ? freteNota : 0;
        const descItem = (descCents[idx] || 0) / 100;
        const prod =
          `<prod><cProd>${this.esc(it.sku)}</cProd><cEAN>${it.ean}</cEAN><xProd>${this.esc(xProd)}</xProd>` +
          `<NCM>${it.ncm}</NCM><CFOP>${it.cfop}</CFOP><uCom>UN</uCom><qCom>${it.qty.toFixed(4)}</qCom>` +
          `<vUnCom>${this.moneyUn(it.vUn)}</vUnCom><vProd>${this.money(it.vProd)}</vProd>` +
          `<cEANTrib>${it.ean}</cEANTrib><uTrib>UN</uTrib><qTrib>${it.qty.toFixed(4)}</qTrib>` +
          `<vUnTrib>${this.moneyUn(it.vUn)}</vUnTrib>` +
          // Ordem do schema 4.00 em <prod>: vFrete, vSeg, vDesc, vOutro, indTot.
          (freteItem > 0 ? `<vFrete>${this.money(freteItem)}</vFrete>` : '') +
          (descItem > 0 ? `<vDesc>${this.money(descItem)}</vDesc>` : '') +
          `<indTot>1</indTot></prod>`;
        let icms: string;
        let icmsUfDest = '';
        if (crt3) {
          const pIcms = p.interestadual ? aliqInter : aliqInterna;
          // BASE = só a MERCADORIA (dono 15/08): imposto não incide nem sobre
          // o frete nem sobre o desconto. Antes o frete entrava na base
          // (art. 13 LC 87/96) e o desconto não saía dela.
          const vBC = this.baseTributavel(it.vProd, descItem);
          const vIcms = Math.round(vBC * pIcms) / 100;
          totBC += vBC;
          totICMS += vIcms;
          icms = `<ICMS><ICMS00><orig>0</orig><CST>00</CST><modBC>3</modBC><vBC>${this.money(vBC)}</vBC><pICMS>${pIcms.toFixed(4)}</pICMS><vICMS>${this.money(vIcms)}</vICMS></ICMS00></ICMS>`;
          if (temDifal) {
            const vFcp = Math.round(vBC * pFcpDest) / 100;
            const vDifal = Math.round(vBC * Math.max(0, pIcmsUfDest - pIcms)) / 100;
            totFcpUfDest += vFcp;
            totIcmsUfDest += vDifal;
            icmsUfDest =
              `<ICMSUFDest><vBCUFDest>${this.money(vBC)}</vBCUFDest>` +
              (pFcpDest > 0 ? `<vBCFCPUFDest>${this.money(vBC)}</vBCFCPUFDest><pFCPUFDest>${pFcpDest.toFixed(4)}</pFCPUFDest>` : '') +
              `<pICMSUFDest>${pIcmsUfDest.toFixed(4)}</pICMSUFDest><pICMSInter>${pIcms.toFixed(2)}</pICMSInter>` +
              `<pICMSInterPart>100.00</pICMSInterPart>` +
              (pFcpDest > 0 ? `<vFCPUFDest>${this.money(vFcp)}</vFCPUFDest>` : '') +
              `<vICMSUFDest>${this.money(vDifal)}</vICMSUFDest><vICMSUFRemet>0.00</vICMSUFRemet></ICMSUFDest>`;
          }
        } else {
          // Simples Nacional — CSOSN 102 (tributada, sem crédito), igual à NFC-e.
          icms = `<ICMS><ICMSSN102><orig>0</orig><CSOSN>102</CSOSN></ICMSSN102></ICMS>`;
        }
        const vBCItem = this.baseTributavel(it.vProd, descItem);
        const vPisItem = crt3 ? Math.round(vBCItem * pPIS) / 100 : 0;
        const vCofItem = crt3 ? Math.round(vBCItem * pCOFINS) / 100 : 0;
        totPIS += vPisItem;
        totCOFINS += vCofItem;
        const pisCofins = crt3
          ? `<PIS><PISAliq><CST>01</CST><vBC>${this.money(vBCItem)}</vBC><pPIS>${pPIS.toFixed(4)}</pPIS><vPIS>${this.money(vPisItem)}</vPIS></PISAliq></PIS><COFINS><COFINSAliq><CST>01</CST><vBC>${this.money(vBCItem)}</vBC><pCOFINS>${pCOFINS.toFixed(4)}</pCOFINS><vCOFINS>${this.money(vCofItem)}</vCOFINS></COFINSAliq></COFINS>`
          : `<PIS><PISNT><CST>07</CST></PISNT></PIS><COFINS><COFINSNT><CST>07</CST></COFINSNT></COFINS>`;
        const ibi = this.ibscbsItem(ib, vBCItem);
        if (ib.on) {
          ibTot.vBC += vBCItem;
          ibTot.vIBSUF += ibi.vIBSUF;
          ibTot.vIBSMun += ibi.vIBSMun;
          ibTot.vCBS += ibi.vCBS;
        }
        // vItem (grupo VB): obrigatório junto do IBSCBS — cStat 225 sem ele
        return `<det nItem="${idx + 1}">${prod}<imposto>${icms}${pisCofins}${icmsUfDest}${ibi.xml}</imposto>${ib.on ? `<vItem>${vBCItem.toFixed(2)}</vItem>` : ''}</det>`;
      })
      .join('');

    const vTot = this.money(p.valorTotal);
    // vNF = mercadoria − desconto + frete (regra de validação da SEFAZ).
    const vNF = this.money(p.valorTotal - descNota + freteNota);
    // ICMSTot: os campos do DIFAL (vFCPUFDest/vICMSUFDest/vICMSUFRemet) entram
    // logo após vICMSDeson quando a partilha existe.
    const difalTot = temDifal
      ? `<vFCPUFDest>${this.money(totFcpUfDest)}</vFCPUFDest><vICMSUFDest>${this.money(totIcmsUfDest)}</vICMSUFDest><vICMSUFRemet>0.00</vICMSUFRemet>`
      : '';
    const total =
      `<total><ICMSTot><vBC>${this.money(totBC)}</vBC><vICMS>${this.money(totICMS)}</vICMS><vICMSDeson>0.00</vICMSDeson>` +
      difalTot +
      `<vFCP>0.00</vFCP><vBCST>0.00</vBCST><vST>0.00</vST><vFCPST>0.00</vFCPST><vFCPSTRet>0.00</vFCPSTRet>` +
      `<vProd>${vTot}</vProd><vFrete>${this.money(freteNota)}</vFrete><vSeg>0.00</vSeg><vDesc>${this.money(descNota)}</vDesc><vII>0.00</vII>` +
      `<vIPI>0.00</vIPI><vIPIDevol>0.00</vIPIDevol><vPIS>${this.money(totPIS)}</vPIS><vCOFINS>${this.money(totCOFINS)}</vCOFINS><vOutro>0.00</vOutro><vNF>${vNF}</vNF></ICMSTot>${this.ibscbsTot(ib, ibTot, vNF)}</total>`;

    // Com frete, modFrete=0 (emitente contrata os Correios e repassa) — 9
    // ("sem transporte") com vFrete > 0 e rejeicao na regra de validacao.
    const transp = `<transp><modFrete>${freteNota > 0 ? '0' : '9'}</modFrete></transp>`;
    // cStat 441: tPag 99 (outros) exige a descrição <xPag> junto.
    const pag = `<pag><detPag><tPag>99</tPag><xPag>OUTROS</xPag><vPag>${vNF}</vPag></detPag></pag>`;
    const cpl = crt3
      ? `Venda ref ${p.saleRef}.`
      : `Venda ref ${p.saleRef}. DOCUMENTO EMITIDO POR ME OU EPP OPTANTE PELO SIMPLES NACIONAL.`;
    const infAdic = `<infAdic><infCpl>${this.esc(cpl)}</infCpl></infAdic>`;

    const infNFe = `<infNFe versao="4.00" Id="NFe${p.chave}">${ide}${emit}${dest}${autXML}${det}${total}${transp}${pag}${infAdic}</infNFe>`;
    return `<?xml version="1.0" encoding="UTF-8"?><NFe xmlns="http://www.portalfiscal.inf.br/nfe">${infNFe}</NFe>`;
  }
}
