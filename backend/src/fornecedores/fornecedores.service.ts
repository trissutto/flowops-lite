import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ErpService } from '../erp/erp.service';

/**
 * CADASTRO DE FORNECEDOR — nasce no FLOW.
 *
 * Até 01/08 não existia: a lista de fornecedores do Contas a Pagar e dos
 * pedidos de compra vinha de `wincred_fornecedores`, cópia da tabela do Giga, e
 * não havia nenhum jeito de criar um. Fornecedor novo só pelo Wincred desktop —
 * que ninguém usa mais. Não era dependência do Giga: era ausência de função.
 *
 * O fornecedor é gravado aqui e o Giga recebe réplica pela fila, igual às
 * categorias de produto.
 *
 * ── DECISÕES QUE VIERAM DA MEDIÇÃO (01/08) ──
 *
 * · Faixa 90.000+. `fornecedores.CODIGO` é int(11) e o Giga usa até 10.526.
 * · CNPJ NÃO é obrigatório nem único. O cadastro atual tem 694 fornecedores
 *   sem CNPJ e 76 CNPJs repetidos — exigir qualquer das duas regras travaria a
 *   edição de quem já está lá. A tela avisa sobre repetido, mas não bloqueia.
 * · Os limites de tamanho vêm das colunas reais do Giga (RAZAOSOCIAL 50,
 *   CIDADE 30, UF 2…). Truncar no meio criaria fornecedor duplicado no Giga.
 */
@Injectable()
export class FornecedoresService {
  private readonly logger = new Logger(FornecedoresService.name);

  /** Início da faixa do Flow. Giga usa até 10.526 (medido em 01/08). */
  private static readonly BASE = 90_000;
  private static readonly TETO = 2_000_000_000;

  /** Tamanho máximo de cada campo, igual à coluna do Giga. */
  private static readonly LIMITES: Record<string, number> = {
    razaoSocial: 50, fantasia: 50, cnpj: 18, ie: 18, endereco: 50,
    bairro: 30, cidade: 30, uf: 2, ddd: 5, fone: 16, fax: 16,
    cep: 10, email: 50, contato: 50,
  };

  constructor(
    private readonly prisma: PrismaService,
    private readonly erp: ErpService,
  ) {}

  /** Corta no limite da coluna e devolve null pra vazio. */
  private campo(v: any, nome: string): string | null {
    const s = String(v ?? '').trim();
    if (!s) return null;
    return s.slice(0, FornecedoresService.LIMITES[nome] ?? 50);
  }

  async listar(q?: string, apenasFlow = false) {
    const busca = String(q || '').trim();
    const where: any = {};
    if (apenasFlow) where.flowIsSource = true;
    if (busca) {
      where.OR = [
        { razaoSocial: { contains: busca, mode: 'insensitive' } },
        { fantasia: { contains: busca, mode: 'insensitive' } },
        { cnpj: { contains: busca.replace(/\D/g, '') } },
      ];
      if (/^\d+$/.test(busca)) where.OR.push({ codigo: Number(busca) });
    }
    // SEM take (dono 06/08: "preciso de todos") — o corte em 200 escondia o
    // resto do cadastro sem dizer nada. São ~10 mil linhas leves; o teto alto
    // é só corta-fogo contra crescimento absurdo, não paginação disfarçada.
    return (this.prisma as any).wincredFornecedor.findMany({
      where,
      orderBy: [{ razaoSocial: 'asc' }],
      take: 30_000,
    });
  }

  async buscar(codigo: number) {
    const f = await (this.prisma as any).wincredFornecedor.findUnique({ where: { codigo } });
    if (!f) throw new NotFoundException('Fornecedor não encontrado');
    return f;
  }

  /** Avisa (sem bloquear) se o CNPJ já está em uso — o cadastro legado repete. */
  async checarCnpj(cnpj: string, ignorarCodigo?: number) {
    const limpo = String(cnpj || '').replace(/\D/g, '');
    if (limpo.length < 11) return { duplicado: false, existentes: [] as any[] };
    const existentes = await (this.prisma as any).wincredFornecedor.findMany({
      where: {
        cnpj: { contains: limpo },
        ...(ignorarCodigo ? { codigo: { not: ignorarCodigo } } : {}),
      },
      select: { codigo: true, razaoSocial: true, fantasia: true },
      take: 5,
    });
    return { duplicado: existentes.length > 0, existentes };
  }

  /**
   * Próximo código da faixa 90.000+. A linha da sequência é `categoria_sequence`
   * (`tipo`, `lastSeq`) — a mesma do grupo/subgrupo. Até 01/12/2026 este método
   * gravava colunas que a tabela nunca teve (`base`/`proximo`/`teto`) e TODO
   * "Novo fornecedor" voltava 500. O maior código já gravado na faixa entra na
   * conta: sequência e tabela não podem divergir e fundir dois fornecedores.
   */
  private async proximoCodigo(): Promise<number> {
    return this.prisma.$transaction(async (tx: any) => {
      const cur = await tx.categoriaSequence.findUnique({ where: { tipo: 'fornecedor' } });
      const maior = await tx.wincredFornecedor.aggregate({
        where: { codigo: { gte: FornecedoresService.BASE } },
        _max: { codigo: true },
      });
      const ultimo = Math.max(
        FornecedoresService.BASE - 1,
        Number(cur?.lastSeq ?? 0) || 0,
        Number(maior?._max?.codigo ?? 0) || 0,
      );
      const proximo = ultimo + 1;
      if (proximo >= FornecedoresService.TETO) {
        throw new BadRequestException('sequência de fornecedor chegou ao teto');
      }
      if (cur) {
        await tx.categoriaSequence.update({ where: { tipo: 'fornecedor' }, data: { lastSeq: proximo } });
      } else {
        await tx.categoriaSequence.create({ data: { tipo: 'fornecedor', lastSeq: proximo } });
      }
      return proximo;
    });
  }

  async criar(dto: any, usuario?: string) {
    const razao = this.campo(dto.razaoSocial, 'razaoSocial');
    if (!razao) throw new BadRequestException('Razão social é obrigatória');

    const codigo = await this.proximoCodigo();
    const dados = this.montar(dto, razao);

    const criado = await (this.prisma as any).wincredFornecedor.create({
      data: { codigo, ...dados, dataCadastro: new Date(), flowIsSource: true, gigaOk: false },
    });

    await this.replicar(codigo, usuario);
    this.logger.log(`[fornecedor] ${codigo} "${razao}" criado no Flow${usuario ? ` por ${usuario}` : ''}`);
    return criado;
  }

  async atualizar(codigo: number, dto: any, usuario?: string) {
    await this.buscar(codigo);
    const razao = this.campo(dto.razaoSocial, 'razaoSocial');
    if (!razao) throw new BadRequestException('Razão social é obrigatória');

    const atualizado = await (this.prisma as any).wincredFornecedor.update({
      where: { codigo },
      data: { ...this.montar(dto, razao), editedAt: new Date(), gigaOk: false },
    });

    await this.replicar(codigo, usuario);
    this.logger.log(`[fornecedor] ${codigo} editado${usuario ? ` por ${usuario}` : ''}`);
    return atualizado;
  }

  /**
   * EXCLUI o fornecedor — Flow primeiro, réplica da exclusão no Giga.
   *
   * Trava: fornecedor com Conta a Pagar apontando pra ele NÃO sai (o vínculo
   * do financeiro ficaria órfão e o histórico de pagamento perderia o nome).
   * A réplica no Giga é obrigatória de verdade: o sync é full-replace, então
   * apagar só no Flow faria o fornecedor RESSUSCITAR no ciclo seguinte —
   * mesmo padrão do marcado do Célio.
   */
  async excluir(codigo: number, usuario?: string) {
    const f = await this.buscar(codigo);

    const contas = await (this.prisma as any).contaPagar.count({
      where: { fornecedorGigaCodigo: codigo, deletedAt: null },
    }).catch(() => 0);
    if (contas > 0) {
      throw new BadRequestException(
        `Este fornecedor tem ${contas} conta(s) a pagar vinculada(s) — excluir deixaria o financeiro órfão. ` +
        `Se ele não é mais usado, apenas pare de lançar nele.`,
      );
    }

    await (this.prisma as any).wincredFornecedor.delete({ where: { codigo } });
    this.logger.warn(
      `[fornecedor] ${codigo} "${f.razaoSocial}" EXCLUÍDO do Flow${usuario ? ` por ${usuario}` : ''}`,
    );

    // Réplica da exclusão — inline, e cai pra fila se o Giga estiver fora.
    const r = await this.erp.deleteFornecedorRow(codigo).catch((e: any) => ({ success: false, error: e?.message }));
    if (!r.success) {
      try {
        await (this.prisma as any).erpOutbox.create({
          data: {
            kind: 'fornecedor_delete',
            saleId: `fornecedor-del-${codigo}`,
            payload: { codigo, usuario: usuario || null },
            status: 'pending',
          },
        });
        this.logger.warn(`[fornecedor] exclusão de ${codigo} no Giga falhou (${r.error}) — na fila`);
      } catch (e2: any) {
        if (String(e2?.code) !== 'P2002') {
          this.logger.error(`[fornecedor] ${codigo} excluído no Flow mas exclusão do Giga NÃO enfileirada: ${e2?.message}`);
        }
      }
    }
    return { ok: true, codigo, razaoSocial: f.razaoSocial };
  }

  private montar(dto: any, razao: string) {
    return {
      razaoSocial: razao,
      fantasia: this.campo(dto.fantasia, 'fantasia'),
      // Guarda só os dígitos: é como o resto do sistema compara CNPJ.
      cnpj: this.campo(String(dto.cnpj ?? '').replace(/\D/g, ''), 'cnpj'),
      ie: this.campo(dto.ie, 'ie'),
      endereco: this.campo(dto.endereco, 'endereco'),
      bairro: this.campo(dto.bairro, 'bairro'),
      cidade: this.campo(dto.cidade, 'cidade'),
      uf: this.campo(String(dto.uf ?? '').toUpperCase(), 'uf'),
      ddd: this.campo(String(dto.ddd ?? '').replace(/\D/g, ''), 'ddd'),
      fone: this.campo(dto.fone, 'fone'),
      fax: this.campo(dto.fax, 'fax'),
      cep: this.campo(String(dto.cep ?? '').replace(/\D/g, ''), 'cep'),
      email: this.campo(dto.email, 'email'),
      contato: this.campo(dto.contato, 'contato'),
      // OBS é blob no Giga — grava como bytes pra não quebrar a réplica.
      obs: dto.obs ? Buffer.from(String(dto.obs).slice(0, 500), 'utf8') : null,
    };
  }

  /**
   * Réplica no Giga: tenta inline e cai pra fila. Nunca lança — o fornecedor já
   * existe no Flow e derrubar aqui impediria o cadastro por causa de um banco
   * que é só espelho.
   */
  private async replicar(codigo: number, usuario?: string): Promise<void> {
    try {
      const f = await (this.prisma as any).wincredFornecedor.findUnique({ where: { codigo } });
      await (this.erp as any).replicarFornecedorInline(f);
      await (this.prisma as any).wincredFornecedor.update({
        where: { codigo }, data: { gigaOk: true },
      });
    } catch (e: any) {
      try {
        await (this.prisma as any).erpOutbox.create({
          data: {
            kind: 'fornecedor_upsert',
            saleId: `fornecedor-${codigo}`,
            payload: { codigo, usuario: usuario || null },
            status: 'pending',
          },
        });
        this.logger.warn(`[fornecedor] Giga indisponível (${e?.message}) — ${codigo} vale no Flow, réplica na fila`);
      } catch (e2: any) {
        if (String(e2?.code) === 'P2002') return; // já enfileirado
        this.logger.error(`[fornecedor] ${codigo} criado no Flow mas NÃO enfileirado: ${e2?.message}`);
      }
    }
  }
}
