// Mock da API do FlowOps pra preview local do FRONTEND (porta 3001, prefixo /api).
// Uso: entrada "mock-api" do .claude/launch.json. Cobre só o que a tela em
// desenvolvimento precisa — hoje: /loja/reposicao (cascata) e /site/estornos
// (senha do mock: "123").
//
// ⚠️ Rodando de dentro de um WORKTREE: o launch.json lido é o do repo
// PRINCIPAL e o caminho `.claude/mock-api.js` resolve lá. Pra previewar a tela
// de um worktree, crie uma entrada temporária apontando pro caminho ABSOLUTO
// deste arquivo (e apague depois) — foi assim que /site/estornos foi conferida.
const http = require('http');

const GRADE = (de, ate) => { const t = []; for (let x = de; x <= ate; x += 2) t.push(String(x)); return t; };
let seq = 5000000;
const sku = () => String(seq++);

const PRODUTOS = [];
const add = (ref, descricao, cor, tamanhos, preco) => {
  for (const t of tamanhos) PRODUTOS.push({ codigo: sku(), ref, cor, tamanho: t, preco, descricao });
};
add('BMM-100', 'BLUSA FEMININA PLUS SIZE MANGA CURTA BMM-100 MARRIE', 'EST OFF WHITE', GRADE(46, 60), 89.9);
add('BMM-100', 'BLUSA FEMININA PLUS SIZE MANGA CURTA BMM-100 MARRIE', 'EST ROSA', GRADE(44, 60), 99.9);
add('BMM-100', 'BLUSA FEMININA PLUS SIZE MANGA CURTA BMM-100 MARRIE', 'MANTEIGA', GRADE(46, 52), 69.9);
add('BMM-100', 'BLUSA FEMININA PLUS SIZE MANGA CURTA BMM-100 MARRIE', 'PISTACHE', ['P', 'M', 'G', 'GG'], 69.9);
add('VLM-222', 'VESTIDO LONGO MANGA CURTA PLUS SIZE VLM-222 MARRIE', 'LARANJA', GRADE(46, 54), 139.9);
add('VLM-222', 'VESTIDO LONGO MANGA CURTA PLUS SIZE VLM-222 MARRIE', 'VINHO', GRADE(46, 54), 139.9);

const EDITOR_ROWS = [['5397334', 'G'], ['5397341', 'GG'], ['7891186984207', 'M'], ['5397310', 'P']].map(([codigo, tamanho]) => ({
  codigo, ref: '5716', descricao: 'MEIA CALCA BALLET ADULTO FIO 60 5716', marca: 'LUPO', cor: 'ROSA', tamanho,
  preco: 59.9, precoDe: null, estoque: 3, estoqueLojas: { '01': 3 },
}));

const norm = (s) => String(s || '').toUpperCase().replace(/[\s-]/g, '');

// Vitrines da ficha — estado da marcação de Novidades (peça inteira × por cor).
const VITRINE_MOCK = { categorias: ['blusas'], subcategorias: ['manga-curta'], novidadeEm: null, cores: {} };

// ── Pedido de compra — código de barras próprio (15/10/2026) ────────────────
// Pedido #123 da LUPO com duas REFs pendentes: 7031 AZUL (cueca, usa o código
// de barras do FORNECEDOR → o leitor pede ao receber) e 7032 PRETO (etiqueta
// nossa). O /receive repete a régua do backend (item marcado sem código = 400)
// e o EAN lido vira o CÓDIGO do SKU gerado (04/11). Também cobre o lançamento (/novo).
const PEDIDOS = new Map();
let poSeq = 124;
let poItemSeq = 1;
const poItem = (orderId, it) => ({
  id: `poi-${poItemSeq++}`, orderId, descricaoBase: 'CUECA BOXER ALGODAO', grupoCode: 9001, grupoNome: 'CUECA',
  subgrupoCode: 9101, subgrupoNome: 'BOXER ALGODAO', ncm: '61071100', cfop: '5102', plusSize: false,
  codigoBarrasProprio: false, eansInformados: null, custoUnit: 10, precoUnit: 23.9, tributoPct: 0, descontoPct: 0,
  tamanhosQtyRecebida: null, skusGerados: null, itemStatus: 'pendente', ...it,
});
const poTotais = (po) => {
  po.totalPecas = po.items.reduce((s, it) => s + Object.values(it.tamanhosQty).reduce((a, b) => a + Number(b || 0), 0), 0);
  po.totalCusto = po.items.reduce((s, it) => s + it.custoUnit * Object.values(it.tamanhosQty).reduce((a, b) => a + Number(b || 0), 0), 0);
  po.totalVenda = po.items.reduce((s, it) => s + it.precoUnit * Object.values(it.tamanhosQty).reduce((a, b) => a + Number(b || 0), 0), 0);
  return po;
};
PEDIDOS.set('po-cb-1', poTotais({
  id: 'po-cb-1', numero: 123, fornecedorNome: 'LUPO', fornecedorCnpj: '11111111000191', marca: 'LUPO',
  dataPedido: new Date().toISOString(), dataPrevista: null, nfNumero: null, observacoes: null, status: 'rascunho',
  recebidoAt: null, cadastroLog: null, origem: null,
  items: [
    poItem('po-cb-1', { ref: '7031', cor: 'AZUL', codigoBarrasProprio: true, tamanhosQty: { P: 2, M: 3, G: 1 } }),
    poItem('po-cb-1', { ref: '7032', cor: 'PRETO', tamanhosQty: { M: 2, G: 2 } }),
  ],
}));
let eanSeq = 800000000001;
const corpoJson = (req) => new Promise((ok) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => ok(b)); });
const receberPedido = (po, body) => {
  const filtro = Array.isArray(body.itemIds) && body.itemIds.length ? new Set(body.itemIds) : null;
  const porItem = new Map((body.itemsRecebidos || []).map((ir) => [ir.itemId, ir]));
  // A régua do backend, ANTES de escrever: item marcado sem código = recusa inteira.
  for (const it of po.items) {
    if (filtro && !filtro.has(it.id)) continue;
    if (it.itemStatus === 'recebido' || !it.codigoBarrasProprio) continue;
    const qtd = porItem.get(it.id)?.tamanhosQty || it.tamanhosQty;
    const tams = Object.keys(qtd).filter((t) => Number(qtd[t]) > 0);
    const lidos = porItem.get(it.id)?.eans || it.eansInformados || {};
    const faltando = tams.filter((t) => !String(lidos[t] || '').trim());
    if (faltando.length) return { code: 400, body: { message: `REF ${it.ref} ${it.cor} (código de barras próprio): sem código de barras no tamanho ${faltando.join(', ')}` } };
  }
  let totalPecas = 0, totalSkusInseridos = 0;
  const log = [];
  for (const it of po.items) {
    if (filtro && !filtro.has(it.id)) continue;
    if (it.itemStatus === 'recebido') continue;
    const qtd = porItem.get(it.id)?.tamanhosQty || it.tamanhosQty;
    const lidos = porItem.get(it.id)?.eans || it.eansInformados || null;
    it.tamanhosQtyRecebida = qtd; it.itemStatus = 'recebido';
    if (it.codigoBarrasProprio && lidos) it.eansInformados = lidos;
    it.skusGerados = Object.keys(qtd).filter((t) => Number(qtd[t]) > 0).map((t) => ({
      // 04/11: o código de barras lido É o código da peça (antes: EAN do Flow + lido só no ean)
      codigo: it.codigoBarrasProprio && lidos?.[t] ? String(lidos[t]).trim().toUpperCase() : String(eanSeq++),
      cor: it.cor, tamanho: t, qty: Number(qtd[t]),
      descricao: `${it.descricaoBase} ${it.ref} ${it.cor} ${t} LUPO`,
      ...(it.codigoBarrasProprio ? { ean: lidos?.[t] || null } : {}),
    }));
    totalPecas += it.skusGerados.reduce((s, x) => s + x.qty, 0); totalSkusInseridos += it.skusGerados.length;
    log.push({ itemId: it.id, ref: it.ref, cor: it.cor, status: 'ok', inseridos: it.skusGerados.length, ...(lidos ? { codigoBarrasProprio: true, eans: lidos } : {}) });
  }
  const pendentes = po.items.filter((x) => x.itemStatus !== 'recebido').length;
  po.status = pendentes > 0 ? 'recebido_parcial' : 'recebido';
  if (!pendentes) po.recebidoAt = new Date().toISOString();
  console.log(`[mock] receive ${po.id}: ${JSON.stringify({ itemIds: body.itemIds, itemsRecebidos: body.itemsRecebidos })}`);
  return { code: 200, body: { ok: true, isParcial: !!filtro, statusFinal: po.status, pendentesRestantes: pendentes, totalPecas, totalSkusInseridos, totalSkusJaExistiam: 0, errors: [], log } };
};

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization, x-estorno-sessao, x-training-mode');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://localhost');
  const json = (obj, code = 200) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (url.pathname === '/api/etiqueta-config') return json({});

  // ── RH — espelho de ponto + atestado de HORAS (26/09/2026) ─────────────────
  // Uma funcionária, setembro/2026, jornada 09–18 (almoço 12–13) seg–sex e
  // 09–13 no sábado. Dia 21/09 (segunda) ela entrou 11:00 com atestado: é o
  // caso do "até tal hora". A prévia repete a conta do backend (interseção da
  // janela com a jornada, sem o almoço) pra tela mostrar o número real.
  const RH_JANELA = (d) => {
    const dow = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (dow === 0) return null;
    if (dow === 6) return { inicio: '09:00', fim: '13:00', almocoInicio: null, almocoFim: null };
    return { inicio: '09:00', fim: '18:00', almocoInicio: '12:00', almocoFim: '13:00' };
  };
  const rhMin = (hhmm) => { const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  const rhPrevisto = (j) => {
    if (!j) return 0;
    let t = rhMin(j.fim) - rhMin(j.inicio);
    if (j.almocoInicio && j.almocoFim) t -= Math.max(0, rhMin(j.almocoFim) - rhMin(j.almocoInicio));
    return Math.max(0, t);
  };
  const rhIso = (d, hhmm) => new Date(`${d}T${hhmm}:00-03:00`).toISOString();
  // Admissão (14/11/2026): dia anterior não cobra jornada. 01/09 (terça) é o
  // caso limpo (zerado); 02/09 tem batida ANTES da ficha (a tela avisa).
  const RH_ADMISSAO = '2026-09-03';
  if (url.pathname === '/api/sellers') {
    return json([{ id: 's1', name: 'MARIA APARECIDA', active: true, cargo: 'VENDEDORA', responsibleStoreId: 'loja01' }]);
  }
  if (url.pathname === '/api/ponto/dia') {
    return json({ data: url.searchParams.get('data'), geradoEm: new Date().toISOString(),
      totais: { funcionarias: 0, trabalhando: 0, almoco: 0, sairam: 0, batidas: 0 }, lojas: [] });
  }
  if (url.pathname === '/api/rh/eventos/tipos') {
    return json([
      { codigo: 'ATESTADO_MEDICO', label: 'Atestado médico', grupo: 'saude', pedeDocumento: true, exigeDocumento: true, admiteParcial: true, abonaJornada: true, justificaAusencia: true, debitaBanco: false, contaComoTrabalhado: false, descontaSalario: false, descontaDSR: false, contaArt130: false, limiteDias: null, esocial: null, nota: 'Até 15 dias, pago pela empresa.' },
      { codigo: 'FOLGA', label: 'Folga (escala)', grupo: 'programado', pedeDocumento: false, exigeDocumento: false, admiteParcial: false, abonaJornada: true, justificaAusencia: true, debitaBanco: false, contaComoTrabalhado: false, descontaSalario: false, descontaDSR: false, contaArt130: false, limiteDias: null, esocial: null, nota: null },
      { codigo: 'TREINAMENTO', label: 'Treinamento', grupo: 'presente', pedeDocumento: false, exigeDocumento: false, admiteParcial: true, abonaJornada: false, justificaAusencia: true, debitaBanco: false, contaComoTrabalhado: true, descontaSalario: false, descontaDSR: false, contaArt130: false, limiteDias: null, esocial: null, nota: null },
      { codigo: 'FALTA_INJUSTIFICADA', label: 'Falta injustificada', grupo: 'ausencia', pedeDocumento: false, exigeDocumento: false, admiteParcial: false, abonaJornada: false, justificaAusencia: false, debitaBanco: false, contaComoTrabalhado: false, descontaSalario: true, descontaDSR: true, contaArt130: true, limiteDias: null, esocial: null, nota: null },
    ]);
  }
  if (url.pathname === '/api/rh/eventos/atestados-pendentes') return json([]);
  if (url.pathname === '/api/rh/eventos' && req.method === 'GET') return json([]);
  if (url.pathname === '/api/rh/eventos' && req.method === 'POST') {
    return lerCorpo(req, (body) => {
      console.log(`[mock] POST /rh/eventos ${JSON.stringify(body)}`);
      json({ ok: true, id: 'ev-mock', ...body });
    });
  }
  if (url.pathname === '/api/rh/eventos/previa') {
    const data = url.searchParams.get('data');
    const tipo = url.searchParams.get('tipo');
    const janela = RH_JANELA(data);
    const minPrevisto = rhPrevisto(janela);
    const parcialPedido = url.searchParams.get('diaInteiro') === '0';
    const hi = rhMin(url.searchParams.get('horaInicio'));
    const hf = rhMin(url.searchParams.get('horaFim'));
    const admiteParcial = ['ATESTADO_MEDICO', 'TREINAMENTO'].includes(tipo);
    const parcial = admiteParcial && parcialPedido && hi !== null && hf !== null && hf > hi;
    let afetados = minPrevisto;
    if (parcial && janela) {
      const ji = rhMin(janela.inicio), jf = rhMin(janela.fim);
      afetados = Math.max(0, Math.min(jf, hf) - Math.max(ji, hi));
      if (janela.almocoInicio) {
        const ai = rhMin(janela.almocoInicio), af = rhMin(janela.almocoFim);
        afetados -= Math.max(0, Math.min(Math.min(jf, hf), af) - Math.max(Math.max(ji, hi), ai));
      }
      afetados = Math.max(0, Math.min(minPrevisto, afetados));
    }
    const efeito = tipo === 'ATESTADO_MEDICO' || tipo === 'FOLGA' ? 'abona' : tipo === 'TREINAMENTO' ? 'credita' : 'nenhum';
    if (efeito === 'nenhum') afetados = 0;
    const dow = ['DOM', 'SEG', 'TER', 'QUA', 'QUI', 'SEX', 'SAB'][new Date(`${data}T12:00:00Z`).getUTCDay()];
    console.log(`[mock] previa ${tipo} ${data} ${parcial ? `${url.searchParams.get('horaInicio')}-${url.searchParams.get('horaFim')}` : 'dia inteiro'} -> ${afetados}/${minPrevisto}`);
    return json({ data, diaSemana: dow, janela, folga: dow === 'DOM', semCadastro: false,
      minPrevisto, minAfetados: afetados, minRestantes: Math.max(0, minPrevisto - afetados),
      efeito, parcial, foraDaJornada: parcial && minPrevisto > 0 && efeito !== 'nenhum' && afetados === 0,
      tipo: { codigo: tipo, label: tipo, admiteParcial } });
  }
  if (url.pathname === '/api/ponto/manual' && req.method === 'POST') {
    return lerCorpo(req, (body) => {
      console.log(`[mock] POST /ponto/manual ${JSON.stringify(body)}`);
      json({ id: `r-manual-${Date.now()}`, source: 'manual_admin', justificado: true, ...body, storeId: body.storeId || 'loja01 (resolvida pelo cadastro)' });
    });
  }
  if (url.pathname === '/api/ponto/espelho') {
    const ano = Number(url.searchParams.get('ano')) || 2026;
    const mes = Number(url.searchParams.get('mes')) || 9;
    const ultimo = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
    const dias = [];
    let tT = 0, tP = 0;
    for (let d = 1; d <= ultimo; d++) {
      const data = `${ano}-${String(mes).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const janela = RH_JANELA(data);
      const diaSemana = ['DOM', 'SEG', 'TER', 'QUA', 'QUI', 'SEX', 'SAB'][new Date(`${data}T12:00:00Z`).getUTCDay()];
      const antesDaAdmissao = data < RH_ADMISSAO;
      const passado = data >= '2026-09-02' && data <= '2026-09-25' && janela;
      const minPrevisto = antesDaAdmissao && !passado ? 0 : rhPrevisto(janela);
      const atrasada = data === '2026-09-21';
      const horas = !passado ? null
        : diaSemana === 'SAB' ? { entrada: '09:02', saida: '13:01' }
        : { entrada: atrasada ? '11:00' : '08:58', saida_almoco: '12:03', volta_almoco: '13:00', saida: '18:04' };
      const registros = horas ? Object.entries(horas).map(([tipo, h]) => ({ id: `r-${d}-${tipo}`, tipo, timestamp: rhIso(data, h), source: 'face_pdv', storeId: 'loja01', justificado: false })) : [];
      const ts = (t) => registros.find((r) => r.tipo === t)?.timestamp ?? null;
      let minTrabalhado = 0;
      if (ts('entrada') && ts('saida')) {
        minTrabalhado = (new Date(ts('saida')) - new Date(ts('entrada'))) / 60000;
        if (ts('saida_almoco') && ts('volta_almoco')) minTrabalhado -= (new Date(ts('volta_almoco')) - new Date(ts('saida_almoco'))) / 60000;
      }
      minTrabalhado = Math.round(minTrabalhado);
      tT += minTrabalhado; tP += minPrevisto;
      dias.push({ data, diaSemana, folga: !janela, entrada: ts('entrada'), saidaAlmoco: ts('saida_almoco'), voltaAlmoco: ts('volta_almoco'), saida: ts('saida'),
        minTrabalhado, minPrevisto, saldoMin: minTrabalhado - minPrevisto, batidas: registros.length, registros,
        completo: !!ts('entrada') && !!ts('saida'), justificado: false, eventos: [], minAbonado: 0, minDebitadoBanco: 0, abonado: false, faltaInjustificada: false, janela,
        // Dia de DUAS batidas (sem almoço cadastrado) — o "preencher pela jornada" (14/11) lê isto.
        semIntervalo: !!janela && !janela.almocoInicio, antesDaAdmissao });
    }
    return json({ seller: { id: 's1', name: 'MARIA APARECIDA', cargo: 'VENDEDORA', storeId: null /* API velha: caixa sem responsável (14/11) */ }, periodo: { ano, mes },
      vinculo: { admissao: RH_ADMISSAO },
      dias, totais: { minTrabalhado: tT, minPrevisto: tP, saldoMin: tT - tP, minAbonado: 0, minDebitadoBanco: 0 } });
  }

  if (url.pathname === '/api/purchase-orders/reposicao/buscar') {
    const q = norm(url.searchParams.get('q'));
    const out = PRODUTOS.filter((p) => norm(p.ref).includes(q) || norm(p.descricao).includes(q));
    console.log(`[mock] buscar q="${url.searchParams.get('q')}" -> ${out.length}`);
    return json(out);
  }

  // Bipe: codigo exato -> a peca; 7891234567890 = mesmo codigo de barras em 2
  // cadastros; 666666 = erro de consulta; o resto = nao cadastrado.
  if (url.pathname === '/api/purchase-orders/reposicao/bipe') {
    const c = String(url.searchParams.get('codigo') || '').trim();
    if (c === '666666') return json({ message: 'banco fora' }, 500);
    const out = c === '7891234567890' ? PRODUTOS.slice(0, 2) : PRODUTOS.filter((p) => p.codigo === c);
    console.log(`[mock] bipe codigo="${c}" -> ${out.length}`);
    return json(out);
  }

  if (url.pathname === '/api/purchase-orders/reposicao/confirmar' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { items = [], apenasEtiqueta } = JSON.parse(body || '{}');
      const labels = [];
      for (const i of items) {
        for (let n = 0; n < (i.qty || 0); n++) {
          labels.push({ ref: i.ref, cor: i.cor, tamanho: i.tamanho, codigo: i.codigo, preco: i.preco, marca: 'MARRIE', descricao: i.descricao });
        }
      }
      console.log(`[mock] confirmar apenasEtiqueta=${!!apenasEtiqueta} items=${items.length} labels=${labels.length}`);
      json({ ok: true, total: labels.length, labels });
    });
    return;
  }

  // ── Pedido de compra: lançamento (/novo) e tela do pedido (/[id]) ──────────
  if (url.pathname === '/api/purchase-orders/lookups/fornecedores') {
    return json([{ nome: 'LUPO S/A', fantasia: 'LUPO', cnpj: '11111111000191', marcas: ['LUPO'] }]);
  }
  if (url.pathname === '/api/purchase-orders/lookups/grupos') return json([{ codigo: 9001, nome: 'CUECA' }]);
  if (url.pathname === '/api/purchase-orders/lookups/subgrupos') return json([{ codigo: 9101, nome: 'BOXER ALGODAO' }]);
  if (url.pathname === '/api/purchase-orders/categorias') return json([]);
  if (url.pathname === '/api/atributos-peca') return json({ tecido: [], colecao: [], ocasiao: [], modelagem: [] });
  if (url.pathname === '/api/purchase-orders' && req.method === 'POST') {
    corpoJson(req).then((b) => {
      const h = JSON.parse(b || '{}');
      const id = `po-${poSeq}`;
      const po = poTotais({ id, numero: poSeq++, fornecedorNome: h.fornecedorNome || 'LUPO', fornecedorCnpj: h.fornecedorCnpj || null,
        marca: h.marca || null, dataPedido: new Date().toISOString(), dataPrevista: null, nfNumero: null, observacoes: null,
        status: 'rascunho', recebidoAt: null, cadastroLog: null, origem: null, items: [] });
      PEDIDOS.set(id, po);
      console.log(`[mock] pedido criado ${id}`);
      json(po);
    });
    return;
  }
  const mItems = /^\/api\/purchase-orders\/([^/]+)\/items$/.exec(url.pathname);
  if (mItems && req.method === 'POST') {
    const po = PEDIDOS.get(mItems[1]);
    if (!po) return json({ message: 'Pedido não encontrado' }, 404);
    corpoJson(req).then((b) => {
      const it = JSON.parse(b || '{}');
      const novo = poItem(po.id, { ref: it.ref, cor: it.cor, codigoBarrasProprio: !!it.codigoBarrasProprio, tamanhosQty: it.tamanhosQty || {},
        custoUnit: Number(it.custoUnit || 10), precoUnit: Number(it.precoUnit || 23.9), plusSize: !!it.plusSize });
      po.items.push(novo); poTotais(po);
      console.log(`[mock] item ${novo.id} ${novo.ref} ${novo.cor} codigoBarrasProprio=${novo.codigoBarrasProprio}`);
      json(novo);
    });
    return;
  }
  const mItem = /^\/api\/purchase-orders\/items\/([^/]+)$/.exec(url.pathname);
  if (mItem && (req.method === 'PATCH' || req.method === 'DELETE')) {
    for (const po of PEDIDOS.values()) {
      const it = po.items.find((x) => x.id === mItem[1]);
      if (!it) continue;
      if (req.method === 'DELETE') { po.items = po.items.filter((x) => x.id !== it.id); poTotais(po); return json({ ok: true }); }
      corpoJson(req).then((b) => {
        const patch = JSON.parse(b || '{}');
        Object.assign(it, patch); poTotais(po);
        console.log(`[mock] PATCH item ${it.id}: ${b}`);
        json(it);
      });
      return;
    }
    return json({ message: 'Item não encontrado' }, 404);
  }
  const mReceive = /^\/api\/purchase-orders\/([^/]+)\/receive$/.exec(url.pathname);
  if (mReceive && req.method === 'POST') {
    const po = PEDIDOS.get(mReceive[1]);
    if (!po) return json({ message: 'Pedido não encontrado' }, 404);
    corpoJson(req).then((b) => { const r = receberPedido(po, JSON.parse(b || '{}')); json(r.body, r.code); });
    return;
  }
  // Etiquetas do pedido: o número impresso é o código de barras do
  // fornecedor quando a peça tem um (ean), senão o código do Flow.
  const mLabels = /^\/api\/purchase-orders\/([^/]+)\/labels$/.exec(url.pathname);
  if (mLabels && req.method === 'GET') {
    const po = PEDIDOS.get(mLabels[1]);
    if (!po) return json({ message: 'Pedido não encontrado' }, 404);
    const labels = [];
    for (const it of po.items) {
      for (const s of it.skusGerados || []) {
        for (let n = 0; n < s.qty; n++) {
          labels.push({ ref: it.ref, cor: s.cor, tamanho: s.tamanho, codigo: s.codigo, codigoBarras: s.ean || s.codigo,
            preco: it.precoUnit, marca: po.marca, descricao: s.descricao });
        }
      }
    }
    return json({ total: labels.length, labels });
  }
  const mPo = /^\/api\/purchase-orders\/([^/]+)$/.exec(url.pathname);
  if (mPo && req.method === 'GET' && PEDIDOS.has(mPo[1])) return json(PEDIDOS.get(mPo[1]));

  // ── PDV mínimo pro header renderizar (metas, 29/08) ────────────────────────
  if (url.pathname === '/api/stores') {
    return json([
      { code: '01', name: 'SANTOS', active: true },
      { code: '06', name: 'SOROCABA', active: true },
      { code: '07', name: 'PRAIA GRANDE', active: true },
      { code: '11', name: 'ITANHAEM', active: true },
      { code: '13', name: 'SITE', active: true },
    ]);
  }
  // ── Vitrines da ficha (/retaguarda/produto-master) — NOVIDADE POR COR (12/12/2026).
  // Repete a régua do backend: peça inteira OU cores escolhidas, nunca os dois;
  // cor já marcada mantém a data, lista vazia é recusa.
  if (url.pathname === '/api/loja-catalog/classificacao/arvore') {
    return json({
      categorias: [{ slug: 'blusas', nome: 'Blusas', ativo: true }, { slug: 'vestidos', nome: 'Vestidos', ativo: true }],
      subcategorias: [{ slug: 'manga-curta', nome: 'Manga curta', pai: 'blusas', ativo: true }],
    });
  }
  if (/^\/api\/loja-catalog\/classificacao\/peca\/[^/]+$/.test(url.pathname)) {
    const DIA = 86400000;
    const ficha = () => {
      const agora = Date.now();
      const cores = Object.entries(VITRINE_MOCK.cores).map(([cor, c]) => ({
        cor, viva: true, em: new Date(c.em).toISOString(), por: c.por, ate: new Date(c.em + 60 * DIA).toISOString(),
      }));
      const manual = VITRINE_MOCK.novidadeEm != null;
      const ate = manual
        ? new Date(VITRINE_MOCK.novidadeEm + 60 * DIA).toISOString()
        : cores.map((c) => c.ate).sort().slice(-1)[0] ?? null;
      return {
        ok: true, ref: '700746', nome: 'BLUSA FEMININA MANGA CURTA', publicado: true, refs: ['700746'],
        categorias: VITRINE_MOCK.categorias, subcategorias: VITRINE_MOCK.subcategorias, principal: 'blusas',
        novidade: {
          noAr: manual || cores.length > 0, motivo: manual || cores.length ? 'manual' : null,
          manual, manualEm: manual ? new Date(VITRINE_MOCK.novidadeEm).toISOString() : null,
          manualPor: manual ? 'matriz@mock' : null, manualVencidaEm: null, porIdade: false,
          publicadoEm: new Date(agora - 300 * DIA).toISOString(), ate, janelaDias: 60,
          modo: manual ? 'todas' : cores.length ? 'cores' : null,
          cores,
          coresDisponiveis: [
            { cor: 'MARINHO', estoque: 14 }, { cor: 'OFF WHITE', estoque: 22 },
            { cor: 'PRETO', estoque: 31 }, { cor: 'VERDE', estoque: 0 }, { cor: 'VERMELHO', estoque: 18 },
          ],
        },
      };
    };
    if (req.method === 'GET') return json(ficha());
    if (req.method === 'POST') {
      return corpoJson(req).then((bruto) => {
        const b = JSON.parse(bruto || '{}');
        console.log('[mock] POST vitrines', bruto);
        if (b.novidade === true && Array.isArray(b.novidadeCores) && !b.novidadeCores.length) {
          return json({ ok: false, erro: 'Escolha pelo menos uma cor pra subir em Novidades — ou volte pra "Todas as cores".' });
        }
        VITRINE_MOCK.categorias = b.categorias ?? [];
        VITRINE_MOCK.subcategorias = b.subcategorias ?? [];
        if (b.novidade === false) {
          VITRINE_MOCK.novidadeEm = null;
          VITRINE_MOCK.cores = {};
        } else if (b.novidade === true && Array.isArray(b.novidadeCores)) {
          const novo = {};
          for (const c of b.novidadeCores) {
            novo[c] = VITRINE_MOCK.cores[c] && !b.renovarNovidade ? VITRINE_MOCK.cores[c] : { em: Date.now(), por: 'matriz@mock' };
          }
          VITRINE_MOCK.cores = novo;
          VITRINE_MOCK.novidadeEm = null;
        } else if (b.novidade === true) {
          if (VITRINE_MOCK.novidadeEm == null || b.renovarNovidade) VITRINE_MOCK.novidadeEm = Date.now();
          VITRINE_MOCK.cores = {};
        }
        return json(ficha());
      });
    }
  }
  // Editor de produtos (/retaguarda/editor-produtos): busca + trocar codigo.
  // Codigo novo "5397310" = colisao (ja existe).
  if (url.pathname === '/api/products-editor/search') {
    return json({ rows: EDITOR_ROWS, fonte: 'espelho', warnings: { legendaAtiva: [], classificacao: [] } });
  }
  if (url.pathname === '/api/products-editor/trocar-codigo' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const b = JSON.parse(body || '{}');
      console.log(`[mock] trocar-codigo ${JSON.stringify(b)}`);
      const para = String(b.para || '').trim().toUpperCase();
      if (EDITOR_ROWS.some((r) => r.codigo === para)) {
        return json({ message: `Código ${para} já existe no cadastro ou no estoque — trocar fundiria duas peças. Escolha outro.` }, 400);
      }
      const row = EDITOR_ROWS.find((r) => r.codigo === b.de);
      if (!row) return json({ message: `Código ${b.de} não existe no cadastro` }, 400);
      const tabelas = [
        { tabela: 'cadastro (product)', linhas: 1 },
        { tabela: 'estoque por loja (wincred_estoque)', linhas: 3 },
        { tabela: 'itens de venda do PDV', linhas: 12 },
      ];
      if (b.executar) row.codigo = para;
      return json({ ok: true, previa: !b.executar, de: b.de, para, peca: row, tabelas, totalLinhas: 16, guardarComoEan: /^\d{8,}$/.test(b.de) });
    });
    return;
  }

  // ── Produtos vendidos → Gerar pedido online com PEÇAS ESCOLHIDAS (16/11) ──
  // Duas vendas de hoje na loja 01: v-sel-1 tem CEP + SEDEX (o modal só
  // escolhe peças); v-sel-2 fechou sem CEP (o modal completa o endereço). O
  // POST ecoa o corpo e devolve o `parcial` que o backend devolve. SIMULADO.
  const VENDAS_SEL = (() => {
    const hoje = new Date().toISOString().slice(0, 10);
    const item = (id, sku, ref, cor, tamanho, descricao, total, qty = 1) => ({
      id, sku, ref, cor, tamanho, descricao, qty, precoUnit: total / qty, total, desconto: 0, stockDecreasedAt: `${hoje}T15:38:00.000Z`,
    });
    const base = {
      status: 'finalized', storeCode: '01', storeName: 'Loja Santos', customerName: 'ANA PAULA SOUZA',
      customerCpf: '12345678901', customerPhone: '13999990000', total: 0, desconto: 0,
    };
    const v1 = {
      ...base, id: 'v-sel-1aaaa', entregaTipo: 'sedex', customerCep: '11010100', customerEndereco: 'Rua Amador Bueno',
      customerNumero: '120', customerBairro: 'Centro', customerCidade: 'Santos', customerUf: 'SP', sellerName: 'ZORANTE',
      items: [
        item('it-1', '7891109486238', 'TOP', 'PRETO', '41 42', 'CHINELO TOP HAVAIANAS PRETO 41 42', 43.9),
        item('it-2', '7891186802433', '41018', 'NATURAL', 'G', 'TOP SEM COSTURA 41018 LUPO NATURAL G', 54.9),
        item('it-3', '11481126', '1000004500', 'AZUL', 'G', 'BLUSA FEMININA BASICA MANGA CURTA 4500', 56.9),
        item('it-4', '8000000017093', '138867', 'OFF WHITE', 'M', 'BLUSA FEMININA MANGA CURTA 138867 OFF WHITE', 73.9),
        item('it-5', '11522027', '67995', 'EST BEGE', 'P', 'VESTIDO MANGA CURTA 67995 LUNENDER EST BEGE', 99.9),
        { ...item('it-frete', 'FRETE', 'FRETE', null, null, 'FRETE', 25), stockDecreasedAt: null },
      ],
    };
    v1.total = v1.items.reduce((s, i) => s + i.total, 0);
    const v2 = {
      ...base, id: 'v-sel-2bbbb', entregaTipo: null, customerCep: null, sellerName: 'MARIA', customerName: 'CARLA DIAS',
      items: [
        item('it-6', '7892888887667', '25392', 'CINZA', 'EG4', 'CAMISETA MASC MANGA CURTA 25392 ELITE', 79.9),
        item('it-7', '5397334', '5716', 'ROSA', 'G', 'MEIA CALCA BALLET ADULTO FIO 60 5716', 59.9, 2),
      ],
    };
    v2.total = v2.items.reduce((s, i) => s + i.total, 0);
    return [v1, v2];
  })();
  if (url.pathname === '/api/pdv/produtos-vendidos') {
    const linhas = [];
    for (const v of VENDAS_SEL) {
      for (const it of v.items) {
        linhas.push({
          tipo: 'venda', saleNumber: v.id.slice(0, 8), saleId: v.id, itemId: it.id,
          data: new Date().toISOString().slice(0, 10), hora: v.id.endsWith('aaaa') ? '12:38' : '11:24',
          sku: it.sku, ref: it.ref, cor: it.cor, tamanho: it.tamanho, descricao: it.descricao, qty: it.qty,
          precoUnit: it.precoUnit, total: it.total, storeCode: '01', storeName: 'Loja Santos', sellerName: v.sellerName,
          customerName: v.customerName, customerCpf: v.customerCpf, paymentMethod: 'venda_online',
          paymentsBreakdown: [{ method: 'venda_online', valor: v.total }], saleTotal: v.total,
        });
      }
    }
    const valor = VENDAS_SEL.reduce((s, v) => s + v.total, 0);
    return json({
      linhas,
      totais: { vendasQtd: linhas.length, vendasValor: valor, devolucoesQtd: 0, devolucoesValor: 0, liquidoQtd: linhas.length, liquidoValor: valor },
      conciliacao: {
        totalVendidoLiquido: valor, totalRecebido: valor, diferenca: 0, ok: true,
        porModalidade: { dinheiro: 0, pix: 0, credito: 0, debito: 0, crediario: 0, vale_troca: 0, outros: valor },
      },
    });
  }
  const mSaleSel = /^\/api\/pdv\/sales\/([^/]+)$/.exec(url.pathname);
  if (mSaleSel && req.method === 'GET') {
    const v = VENDAS_SEL.find((x) => x.id === mSaleSel[1]);
    return v ? json(v) : json({ message: 'Venda não encontrada' }, 404);
  }
  const mGerar = /^\/api\/pdv\/sales\/([^/]+)\/gerar-pedido-online$/.exec(url.pathname);
  if (mGerar && req.method === 'POST') {
    return lerCorpo(req, (body) => {
      const v = VENDAS_SEL.find((x) => x.id === mGerar[1]);
      const pecas = (v?.items || []).filter((i) => i.sku !== 'FRETE');
      const ids = Array.isArray(body.itemIds) ? body.itemIds : [];
      const invalida = ids.find((id) => !pecas.some((p) => p.id === id));
      console.log(`[mock] POST gerar-pedido-online ${mGerar[1]} ${JSON.stringify(body)}`);
      if (invalida) return json({ message: `Peça ${invalida} não é desta venda` }, 400);
      const noPedido = ids.length ? pecas.filter((p) => ids.includes(p.id)) : pecas;
      const n = (l) => l.reduce((s, p) => s + p.qty, 0);
      const parcial = ids.length && noPedido.length < pecas.length ? { pecasNoPedido: n(noPedido), pecasDaVenda: n(pecas) } : null;
      json({
        ok: true, jaExistia: false, wcOrderNumber: 'ON-SIMULADO', autoAtendida: false, fechadoNaLoja: false,
        lojaEscolhida: null, storeName: 'Loja Santos (SIMULADO)', estoqueDevolvido: noPedido.length, parcial,
      });
    });
  }
  if (url.pathname === '/api/pdv/customer-resume') return json({ found: false });
  // A retaguarda exige admin; as telas de loja, store. Suba o mock com
  // `--admin` (node .claude/mock-api.js --admin) pra previewar a retaguarda.
  if (url.pathname === '/api/auth/me') {
    const admin = process.argv.includes('--admin');
    // `storeId`/`storeName`: sem eles a home /minha-loja manda o usuário embora.
    return json({
      role: admin ? 'admin' : 'store', storeCode: '01', name: 'Loja Santos',
      ...(admin ? {} : { storeId: 'loja01', storeName: 'LOJA SIMULADA' }),
    });
  }
  // ── Notas do PDV — destinatário CNPJ (16/11/2026, rejeição 181) ───────────
  // /minha-loja/pdv/notas: uma NFC-e REJEITADA com CNPJ no destinatário. A
  // consulta do CNPJ cobre os quatro estados que a tela mostra:
  //   66503871000136 achou (ATIVA) · 20104813000643 achou (BAIXADA) ·
  //   11222333000181 não existe · 00000000000191 fonte fora do ar · resto: dígito errado
  if (url.pathname === '/api/pdv/nfces') {
    return json({
      rows: [{
        id: 'venda-cnpj-1', storeCode: '02', storeName: 'SANTOS', total: 219.8, paymentMethod: 'credito',
        customerName: null, customerCpf: '66503871000136', nfceStatus: 'rejected', nfceNumber: '425', nfceSerie: '06',
        nfceChave: null, nfceProtocolo: null, nfceAutorizadaEm: null, nfceCanceladaEm: null, nfceCancelamentoMotivo: null,
        finalizedAt: new Date().toISOString(), podeCancelar: false, minutosRestantes: 0,
      }],
      summary: { totalNotas: 1, totalValor: 0, autorizadas: 0, canceladas: 0, rejeitadas: 1, porLoja: [] },
    });
  }
  if (url.pathname.startsWith('/api/pdv/cnpj/')) {
    const doc = url.pathname.split('/').pop();
    const cadastro = {
      cnpj: doc, razaoSocial: 'CONDOMINIO EDIFICIO EXCELSIOR', fantasia: null, situacao: 'ATIVA', ativa: true,
      logradouro: 'AVENIDA BARTOLOMEU DE GUSMAO', numero: '22', complemento: null, bairro: 'EMBARE',
      municipio: 'SANTOS', codMunicipio: '3548500', uf: 'SP', cep: '11045400', fonte: 'brasilapi',
    };
    console.log(`[mock] consulta CNPJ ${doc}`);
    if (doc === '66503871000136') return json({ status: 'encontrado', cadastro });
    if (doc === '20104813000643') return json({ status: 'encontrado', cadastro: { ...cadastro, razaoSocial: 'EMPRESA ENCERRADA LTDA', situacao: 'BAIXADA', ativa: false } });
    if (doc === '11222333000181') return json({ status: 'inexistente' });
    if (doc === '00000000000191') return json({ status: 'indisponivel', erro: 'brasilapi: ECONNABORTED' });
    return json({ status: 'invalido' });
  }
  if (/^\/api\/nfe\/venda\/[^/]+$/.test(url.pathname) && req.method === 'GET') return json({ jaEmitida: false });
  if (/^\/api\/nfe\/venda\/[^/]+$/.test(url.pathname) && req.method === 'POST') {
    return lerCorpo(req, (body) => {
      console.log(`[mock] NF-e da venda: ${JSON.stringify(body)}`);
      // ⚠️ Nunca responder "autorizada" aqui: o dono clica no preview e a tela é
      // igual à de produção (16/11/2026 — ele emitiu no mock achando que era real).
      json({ ok: false, xMotivo: 'SIMULADO (mock local) — nada foi enviado à SEFAZ. Emita na tela de produção.' });
    });
  }
  if (/^\/api\/pdv\/sales\/[^/]+\/customer$/.test(url.pathname) && req.method === 'PATCH') {
    return lerCorpo(req, (body) => {
      console.log(`[mock] cliente da venda: ${JSON.stringify(body)}`);
      json({ ok: true });
    });
  }
  if (/^\/api\/pdv\/sales\/[^/]+\/nfce$/.test(url.pathname) && req.method === 'POST') {
    console.log('[mock] reemissão da NFC-e');
    return json({ status: 'rejected', motivo: 'SIMULADO (mock local) — nada foi enviado à SEFAZ. Reemita na tela de produção.' });
  }
  if (url.pathname === '/api/pdv/discount-policy') return json({ freeUpToPct: 5, caixaUpToPct: 10 });
  if (url.pathname === '/api/pdv/convenio/ativo') return json(null);
  // PEDIDO INCOMPLETO no card da loja (23/12/2026, ON-001892): a matriz moveu
  // só a preta pra cá e a blush ficou sem loja — o card avisa qual peça falta.
  // Só com `--pedido-incompleto` (node .claude/mock-api.js --pedido-incompleto):
  // sem a flag a fila segue vazia, senão todo preview do PDV abriria o popup.
  if (url.pathname === '/api/pick-orders/mine' && !process.argv.includes('--pedido-incompleto')) return json([]);
  if (url.pathname === '/api/pick-orders/mine') {
    const agora = new Date().toISOString();
    return json([{
      id: 'card-simulado-1', status: 'new', trackingCode: null, carrier: null, createdAt: agora, updatedAt: agora,
      isTransfer: false, transferToStoreCode: null, servicoEnvio: 'SEDEX', faltamBipar: 1,
      pedidoIncompleto: {
        travaEnvio: true,
        pecas: [{ sku: '8000000048363', ref: 'BMM-100', cor: 'BLUSH', tamanho: '60', descricao: 'BLUSA MANGA CURTA', qty: 1 }],
      },
      order: {
        id: 'pedido-simulado-1', wcOrderId: 960009999, wcOrderNumber: 'ON-SIMULADO', source: 'pdv_online',
        customerName: 'CLIENTE SIMULADA', customerPhone: null, customerCpf: null, customerEmail: null,
        shippingCep: '11000000', shippingAddress: 'Rua de Teste, 1', totalAmount: 149.79, wcDateCreated: agora,
        isPickup: false, pickupStoreCode: null, shippingMethod: 'SEDEX',
        items: [{ id: 'item-1', sku: '11344797', productName: 'BLUSA MANGA CURTA BMM-100 PRETO 60', ref: 'BMM-100', cor: 'PRETO', tamanho: '60', quantity: 1 }],
      },
    }]);
  }
  if (url.pathname === '/api/realignment/mine') return json([]);
  if (url.pathname === '/api/pdv/cobrancas-online') return json([]);
  if (url.pathname === '/api/pdv/carrinhos-abandonados') return json([]);
  if (url.pathname === '/api/pdv/sales' && req.method === 'GET') return json([]);

  // ── Metas (gamificação) — números reais da loja 01 em 29/08/2026 ──────────
  if (url.pathname === '/api/pdv/metas') {
    const metaMes = 192595.57, diasUteis = 26; // seg–sáb de ago/2026
    const metaV = metaMes / 10, metaDiaV = metaV / diasUteis;
    const v = (nome, mes, hoje, extra) => ({
      nome, apelido: null, metaMes: metaV, metaDia: metaDiaV,
      realizadoMes: mes, realizadoHoje: hoje,
      pctMes: Math.round((mes / metaV) * 1000) / 10,
      pctHoje: Math.round((hoje / metaDiaV) * 1000) / 10,
      naWhitelist: extra ? false : true,
    });
    return json({
      mesLabel: 'Agosto de 2026', mesRefLabel: 'Agosto de 2025',
      diasUteisMes: diasUteis,
      diaDoMes: 29, diasNoMes: 31,
      loja: {
        storeCode: '01', storeName: 'SANTOS',
        metaMes, metaDia: metaMes / diasUteis,
        realizadoMes: 149850.44, realizadoHoje: 5095.25,
        pctMes: 77.8, pctHoje: 71.4,
        faltaMes: metaMes - 149850.44, projecaoMes: (149850.44 / 29) * 31,
        semBase: false,
      },
      vendedoras: [
        v('JOELMA', 36958.66, 1804.15),
        v('LETICIA', 18209.66, 163.9),
        v('MARIANA', 16792.95, 2165.35),
        v('ELAINE', 14391.42, 691.95),
        v('MARIA', 13993.49, 269.9),
        v('ZORANTE', 8473.66, 0),
        v('GERENTE REGIONAL', 5000, 0, true),
        v('MAYARA', 159.8, 0),
        v('CAMILA', 0, 0),
        v('THIAGO', 0, 0),
      ],
      atualizadoEm: new Date().toISOString(),
    });
  }
  if (url.pathname === '/api/pdv/metas/ranking') {
    // Participação nas vendas globais da rede (soma = 100)
    const L = (code, name, pct, posicao, minha) => ({
      storeCode: code, storeName: name, pct, posicao, minha: !!minha,
    });
    return json({
      periodo: { from: '2026-07-31', to: '2026-08-29' },
      lojas: [
        L('07', 'PRAIA GRANDE', 18.6, 1),
        L('01', 'SANTOS', 16.2, 2, true),
        L('06', 'SOROCABA', 14.8, 3),
        L('11', 'ITANHAEM', 12.4, 4),
        L('13', 'SITE', 11.1, 5),
        L('08', 'INDAIATUBA', 10.3, 6),
        L('05', 'CAMPINAS', 9.2, 7),
        L('17', 'LOJA NOVA', 7.4, 8),
      ],
      atualizadoEm: new Date().toISOString(),
    });
  }

  // ── Transferências REDE × FRANQUIA (02/09) ────────────────────────────────
  if (url.pathname === '/api/transferencias/rede-franquia') {
    const f = (pecas, valorTotal, shipments) => ({ pecas, valorTotal, valorCusto: Math.round((valorTotal / 2.5) * 100) / 100, shipments });
    return json({
      period: { from: url.searchParams.get('from') || '2026-06-04', to: url.searchParams.get('to') || '2026-09-02' },
      divisor: 2.5,
      flows: {
        redeToFilial: f(6500, 1024956.1, 193),
        filialToRede: f(367, 69946.18, 133),
        redeToRede: f(15324, 2384922.86, 946),
        filialToFilial: f(259, 53196.29, 155),
      },
      totals: f(22450, 3533021.43, 1427),
      pairs: [],
      meta: { ordersWithoutPrice: 28, ordersTotal: 22466 },
    });
  }
  if (url.pathname === '/api/transferencias/estoque-lojas') {
    // Números reais da validação em produção (02/09)
    const L = (code, name, tipo, pecas, valorVenda, pecasSemPreco = 0) => ({
      code, name, tipo, pecas, valorVenda, valorCusto: Math.round((valorVenda / 2.5) * 100) / 100, pecasSemPreco,
    });
    const lojas = [
      L('01', 'SANTOS', 'REDE', 89379, 6584156.59, 7462),
      L('06', 'SOROCABA', 'REDE', 14457, 2669793.14, 13),
      L('07', 'PRAIA GRANDE', 'REDE', 12837, 2242613.69, 3),
      L('11', 'ITANHAEM', 'REDE', 11026, 2013216.32, 6),
      L('15', 'CAMPINAS', 'FILIAL', 9912, 1752025.1, 3),
      L('05', 'INDAIATUBA', 'FILIAL', 9699, 1719945.0, 1),
      L('14', 'PIRACICABA', 'REDE', 9779, 1712104.9, 7),
      L('13', 'SITE', 'REDE', 52, 6844.8, 0),
    ];
    const soma = (list) => {
      const pecas = list.reduce((s, l) => s + l.pecas, 0);
      const valorVenda = Math.round(list.reduce((s, l) => s + l.valorVenda, 0) * 100) / 100;
      return { pecas, valorVenda, valorCusto: Math.round((valorVenda / 2.5) * 100) / 100, pecasSemPreco: list.reduce((s, l) => s + l.pecasSemPreco, 0), lojas: list.length };
    };
    return json({
      divisor: 2.5,
      lojas,
      porTipo: { rede: soma(lojas.filter((l) => l.tipo === 'REDE')), franquia: soma(lojas.filter((l) => l.tipo === 'FILIAL')) },
      totais: soma(lojas),
    });
  }

  // ── ESTORNOS E DEVOLUCOES (22/09) — /site/estornos ──
  // Senha do mock: "123". Cobre porta, busca, ficha, estorno e historico.
  if (url.pathname === '/api/admin/estornos/sessao') {
    return lerCorpo(req, (body) => {
      if (String(body.password || '') !== '123') return json({ message: 'Senha Master/Suprema invalida' }, 403);
      json({ token: 'mock-sessao', nivel: 'MASTER', minutos: 15 });
    });
  }
  if (url.pathname === '/api/admin/estornos/motivos') {
    return json({
      motivos: [
        { codigo: 'devolucao_produto', label: 'Devolucao de produto', exigeTexto: false },
        { codigo: 'cancelamento_pedido', label: 'Cancelamento do pedido', exigeTexto: false },
        { codigo: 'cobranca_duplicada', label: 'Cobranca duplicada', exigeTexto: false },
        { codigo: 'outros', label: 'Outros', exigeTexto: true },
      ],
    });
  }
  if (url.pathname === '/api/admin/estornos/buscar') {
    return json({ pagamentos: ESTORNOS_PAGAMENTOS, total: ESTORNOS_PAGAMENTOS.length });
  }
  if (url.pathname.startsWith('/api/admin/estornos/pagamento/')) {
    const id = decodeURIComponent(url.pathname.split('/').pop());
    const p = ESTORNOS_PAGAMENTOS.find((x) => x.pagamentoId === id) || ESTORNOS_PAGAMENTOS[0];
    return json({ pagamento: p, gatewayOnline: true, statusGateway: 'PAID', historico: [] });
  }
  if (url.pathname === '/api/admin/estornos/solicitar') {
    return lerCorpo(req, (body) => {
      if (String(body.password || '') !== '123') return json({ message: 'Senha Master/Suprema invalida' }, 403);
      const p = ESTORNOS_PAGAMENTOS.find((x) => x.pagamentoId === body.pagamentoId) || ESTORNOS_PAGAMENTOS[0];
      json({
        estorno: {
          id: 'mock-est-1',
          status: body.tipo === 'integral' ? 'processado' : 'processando',
          tipo: body.tipo,
          valorCents: body.tipo === 'integral' ? p.saldoCents : body.valorCents,
          metodo: p.metodo,
          motivo: body.motivo,
          statusGateway: body.tipo === 'integral' ? 'CANCELED' : 'PAID',
          refNumero: p.refNumero,
          clienteEmail: p.clienteEmail,
          createdAt: new Date().toISOString(),
        },
        mensagem: 'ok',
      });
    });
  }
  if (url.pathname === '/api/admin/estornos/historico') {
    const linhas = [
      { id: 'h1', createdAt: new Date().toISOString(), refNumero: 'LP-001311', origem: 'site', clienteNome: 'Maria Aparecida', metodo: 'credit_card', valorCents: 18990, status: 'processado', motivo: 'devolucao_produto', usuarioNome: 'Thiago', nivelAutorizacao: 'SUPREMA' },
      { id: 'h2', createdAt: new Date(Date.now() - 864e5).toISOString(), refNumero: 'ON-000221', origem: 'pdv_online', clienteNome: 'Jussara Lima', metodo: 'pix', valorCents: 7500, status: 'processando', motivo: 'cobranca_duplicada', usuarioNome: 'Marcia', nivelAutorizacao: 'MASTER' },
      { id: 'h3', createdAt: new Date(Date.now() - 2 * 864e5).toISOString(), refNumero: 'LP-001290', origem: 'live', clienteNome: 'Rita de Cassia', metodo: 'pix', valorCents: 12000, status: 'recusado', motivo: 'outros', motivoTexto: 'cliente desistiu', usuarioNome: 'Thiago', nivelAutorizacao: 'MASTER' },
    ];
    return json({
      linhas,
      total: linhas.length,
      resumo: { quantidade: 3, totalCents: 26490, pixCents: 7500, pixQtd: 1, cartaoCents: 18990, cartaoQtd: 1, pendentes: 1, pendentesCents: 7500, erros: 1 },
    });
  }

  // ── INVENTÁRIO — contagem de loja (28/09/2026) ─────────────────────────────
  // Estado em memória: uma sessão aberta na loja 01. O saldo "do sistema" é
  // determinístico por código (pra haver falta e sobra sem sorteio mudando a
  // cada carga) e o bipe resolve pelo CODIGO do catálogo do mock.
  if (url.pathname.startsWith('/api/inventario')) {
    const saldoDe = (codigo) => (Number(String(codigo).slice(-1)) % 4) + 1; // 1..4
    const custoDe = (p) => Math.round((p?.preco ?? 80) * 0.38 * 100) / 100;
    const achar = (cod) => PRODUTOS.find((p) => p.codigo === String(cod).trim().replace(/^0+/, ''));
    const rot = (p) => [p.ref, p.cor, p.tamanho].filter(Boolean).join(' · ');
    const contadoDe = (sku) =>
      INV.bipes.filter((b) => b.sku === sku).reduce((s, b) => s + b.delta, 0);

    const painel = () => ({
      sessao: INV.sessao,
      pecasContadas: INV.bipes.reduce((s, b) => s + b.delta, 0),
      codigosContados: Array.from(new Set(INV.bipes.map((b) => b.sku))).filter(
        (s) => contadoDe(s) > 0,
      ).length,
      ultimos: INV.bipes.slice(-30).reverse(),
      recontar: Object.values(INV.esperado)
        .filter((e) => e.recontarEm)
        .map((e) => ({ sku: e.sku, rotulo: e.rotulo, rodada: e.rodada, contadoNaRodada: contadoDe(e.sku) })),
    });

    if (url.pathname === '/api/inventario/loja') return json(painel());

    if (url.pathname === '/api/inventario' && req.method === 'GET') {
      return json([
        {
          ...INV.sessao,
          storeName: 'SANTOS',
          pecasContadas: INV.bipes.reduce((s, b) => s + b.delta, 0),
        },
      ]);
    }

    if (url.pathname === '/api/inventario/bipar' && req.method === 'POST') {
      return lerCorpo(req, (body) => {
        const p = achar(body?.codigo);
        const sku = p ? p.codigo : String(body?.codigo || '').trim().replace(/^0+/, '');
        if (p && !INV.esperado[sku]) {
          INV.esperado[sku] = {
            sku,
            rotulo: rot(p),
            esperado: saldoDe(sku),
            custo: custoDe(p),
            rodada: 1,
            recontarEm: null,
          };
        }
        INV.bipes.push({
          id: 'b' + INV.bipes.length,
          sku,
          rotulo: p ? rot(p) : null,
          delta: 1,
          naoCadastrado: !p,
          bipadoEm: new Date().toISOString(),
          bipadoPor: 'Loja Santos',
        });
        json({
          ok: true,
          sku,
          rotulo: p ? rot(p) : null,
          contadoDesteCodigo: contadoDe(sku),
          pecasContadas: INV.bipes.reduce((s, b) => s + b.delta, 0),
          naoCadastrado: !p,
          recontagem: !!INV.esperado[sku]?.recontarEm,
        });
      });
    }

    if (url.pathname === '/api/inventario/corrigir' && req.method === 'POST') {
      return lerCorpo(req, () => {
        const ultimo = [...INV.bipes].reverse().find((b) => b.delta === 1);
        if (!ultimo) return json({ error: 'Não há bipe pra tirar' }, 400);
        INV.bipes.push({ ...ultimo, id: 'b' + INV.bipes.length, delta: -1, bipadoEm: new Date().toISOString() });
        json({
          ok: true,
          sku: ultimo.sku,
          rotulo: ultimo.rotulo,
          contadoDesteCodigo: contadoDe(ultimo.sku),
          pecasContadas: INV.bipes.reduce((s, b) => s + b.delta, 0),
        });
      });
    }

    const m = /^\/api\/inventario\/([^/]+)(\/(\w[\w-]*))?$/.exec(url.pathname);
    if (m && req.method === 'GET') {
      const linhas = Object.values(INV.esperado).map((e) => {
        const contado = contadoDe(e.sku);
        const delta = contado - e.esperado;
        return {
          sku: e.sku,
          rotulo: e.rotulo,
          contado,
          esperado: e.esperado,
          delta,
          situacao: delta === 0 ? 'confere' : delta < 0 ? 'faltou' : 'sobrou',
          pecas: Math.abs(delta),
          valor: Math.round(Math.abs(delta) * e.custo * 100) / 100,
          recontar: Math.abs(delta) >= 3 || Math.abs(delta) * e.custo >= 200,
          recontarPedidoEm: e.recontarEm,
          rodada: e.rodada,
          congeladoEm: INV.sessao.abertaEm,
          jaAjustado: INV.ajustes.some((a) => a.sku === e.sku && a.aplicado),
          foraDoSaldo: delta > 0 ? { marcado: delta, cardBipado: 0, remessa: 0 } : null,
          sobraExplicada: delta > 0,
        };
      });
      const div = linhas.filter((l) => l.delta !== 0).sort((a, b) => b.valor - a.valor);
      const faltou = div.filter((l) => l.delta < 0);
      const sobrou = div.filter((l) => l.delta > 0);
      const vf = Math.round(faltou.reduce((s, l) => s + l.valor, 0) * 100) / 100;
      const vs = Math.round(sobrou.reduce((s, l) => s + l.valor, 0) * 100) / 100;
      const naoContados =
        INV.sessao.status === 'aberta'
          ? []
          : PRODUTOS.filter((p) => !INV.esperado[p.codigo])
              .slice(0, 12)
              .map((p) => ({
                sku: p.codigo,
                rotulo: rot(p),
                saldo: saldoDe(p.codigo),
                custo: custoDe(p),
                valor: Math.round(saldoDe(p.codigo) * custoDe(p) * 100) / 100,
              }));
      return json({
        sessao: INV.sessao,
        resumo: {
          skus: linhas.length,
          pecasContadas: INV.bipes.reduce((s, b) => s + b.delta, 0),
          skusConferem: linhas.length - div.length,
          skusFaltou: faltou.length,
          pecasFaltou: faltou.reduce((s, l) => s + l.pecas, 0),
          valorFaltou: vf,
          skusSobrou: sobrou.length,
          pecasSobrou: sobrou.reduce((s, l) => s + l.pecas, 0),
          valorSobrou: vs,
          pecasLiquido: sobrou.reduce((s, l) => s + l.pecas, 0) - faltou.reduce((s, l) => s + l.pecas, 0),
          valorLiquido: Math.round((vs - vf) * 100) / 100,
          semCusto: 0,
          naoContadosSkus: naoContados.length,
          naoContadosPecas: naoContados.reduce((s, n) => s + n.saldo, 0),
          naoContadosValor: Math.round(naoContados.reduce((s, n) => s + n.valor, 0) * 100) / 100,
          naoCadastrados: INV.bipes.filter((b) => b.naoCadastrado && b.delta > 0).length,
          pedidosDeRecontagem: Object.values(INV.esperado).filter((e) => e.recontarEm).length,
        },
        divergencias: div,
        naoContados,
        naoCadastrados: INV.bipes
          .filter((b) => b.naoCadastrado && b.delta > 0)
          .map((b) => ({ sku: b.sku, contado: 1 })),
        vistasDivergentes: [],
        ajustes: INV.ajustes,
      });
    }

    if (m && req.method === 'POST') {
      const acao = m[3];
      return lerCorpo(req, (body) => {
        if (acao === 'encerrar') INV.sessao.status = 'encerrada';
        if (acao === 'reabrir') INV.sessao.status = 'aberta';
        if (acao === 'recontagem') {
          for (const sku of body?.skus || []) {
            if (INV.esperado[sku]) {
              INV.esperado[sku].recontarEm = new Date().toISOString();
              INV.esperado[sku].rodada += 1;
            }
          }
          INV.sessao.status = 'aberta';
          return json({ ok: true, pedidos: (body?.skus || []).length, reaberta: true });
        }
        if (acao === 'aplicar') {
          let n = 0;
          for (const e of Object.values(INV.esperado)) {
            const contado = contadoDe(e.sku);
            if (contado === e.esperado) continue;
            INV.ajustes.push({
              id: 'a' + INV.ajustes.length,
              sku: e.sku,
              rotulo: e.rotulo,
              contado,
              esperado: e.esperado,
              delta: contado - e.esperado,
              tipo: contado > e.esperado ? 'entrada' : 'saida',
              antes: e.esperado,
              depois: contado,
              aplicado: true,
              erro: null,
              criadoEm: new Date().toISOString(),
              criadoPor: 'Thiago',
            });
            n++;
          }
          INV.sessao.status = 'aplicada';
          INV.sessao.aplicadaEm = new Date().toISOString();
          return json({ ok: true, aplicados: n, total: n, falhas: 0, pulados: 0 });
        }
        if (acao === 'zerar-nao-contados') {
          return json({ ok: true, zerados: (body?.skus || []).length, total: (body?.skus || []).length, falhas: 0 });
        }
        json(INV.sessao);
      });
    }
  }

  json({ error: 'mock: rota nao coberta ' + url.pathname }, 404);
});

/** Estado do inventário do mock — uma sessão aberta na loja 01. */
const INV = {
  sessao: {
    id: 'inv-mock-1',
    storeCode: '01',
    status: 'aberta',
    abertaEm: new Date(Date.now() - 3 * 3600e3).toISOString(),
    abertaPor: 'Thiago',
    encerradaEm: null,
    aplicadaEm: null,
    aplicadaPor: null,
    nota: null,
  },
  bipes: [],
  esperado: {},
  ajustes: [],
};

/** Corpo JSON do POST — o mock nasceu só com GET. */
function lerCorpo(req, cb) {
  let bruto = '';
  req.on('data', (c) => { bruto += c; });
  req.on('end', () => {
    try { cb(JSON.parse(bruto || '{}')); } catch { cb({}); }
  });
}

const ESTORNOS_PAGAMENTOS = [
  {
    pagamentoId: 'pagbank:p1', gateway: 'pagbank', chargeId: 'CHAR_ABC123', gatewayOrderId: 'ORDE_1',
    metodo: 'credit_card', metodoLabel: 'Cartao de credito', storeCode: 'SITE',
    valorPagoCents: 18990, pagoEm: new Date(Date.now() - 3 * 864e5).toISOString(),
    estornadoCents: 0, saldoCents: 18990, pode: true, emAndamento: false,
    origem: 'site', refId: 'uuid-1', refNumero: 'LP-001311', refWcOrderId: 1311, refStatus: 'delivered',
    clienteNome: 'Maria Aparecida', clienteCpf: '123.456.789-09', clienteEmail: 'maria@exemplo.com',
    totalCents: 18990, pdvSaleId: null,
    aviso: 'O estorno devolve o dinheiro. O pedido NAO e cancelado automaticamente.',
  },
  {
    pagamentoId: 'pagbank:p2', gateway: 'pagbank', chargeId: 'CHAR_DEF456', gatewayOrderId: 'ORDE_2',
    metodo: 'pix', metodoLabel: 'PIX', storeCode: '01',
    valorPagoCents: 15000, pagoEm: new Date(Date.now() - 10 * 864e5).toISOString(),
    estornadoCents: 5000, saldoCents: 10000, pode: true, emAndamento: false,
    origem: 'pdv_online', refId: 'uuid-2', refNumero: 'ON-000221', refWcOrderId: 950000221, refStatus: 'shipped',
    clienteNome: 'Jussara Lima', clienteCpf: null, clienteEmail: 'jussara@exemplo.com',
    totalCents: 15000, pdvSaleId: 'venda-2',
    aviso: 'Venda online do PDV. O estorno devolve o dinheiro; a venda e o estoque continuam como estao.',
  },
  {
    pagamentoId: 'pagarme:p3', gateway: 'pagarme', chargeId: 'ch_old', gatewayOrderId: 'or_old',
    metodo: 'pix', metodoLabel: 'PIX', storeCode: 'SITE',
    valorPagoCents: 22000, pagoEm: new Date(Date.now() - 120 * 864e5).toISOString(),
    estornadoCents: 0, saldoCents: 22000, pode: false,
    motivoBloqueio: 'Devolucao de PIX so ate 90 dias do pagamento (este tem 120 dias). Faca por outro meio.',
    emAndamento: false,
    origem: 'live', refId: 'uuid-3', refNumero: 'LP-001290', refWcOrderId: 1290, refStatus: 'delivered',
    clienteNome: 'Rita de Cassia', clienteCpf: null, clienteEmail: null, totalCents: 22000, pdvSaleId: null,
  },
];

server.listen(3001, () => console.log('mock-api na 3001 (prefixo /api)'));
