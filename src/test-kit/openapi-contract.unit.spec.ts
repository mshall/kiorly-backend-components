import { checkAgainstSchema, operationsWithout2xxSchema, responseSchemaOf, type OpenApiDoc } from './openapi-contract';

const doc: OpenApiDoc = {
  paths: {
    '/api/v1/a': { get: { responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/A' } } } } } } },
    '/api/v1/b': { get: { responses: { 204: {} } } },
  },
  components: { schemas: { A: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, n: { type: 'integer' }, k: { type: 'string', enum: ['X', 'Y'] }, z: { type: 'string', nullable: true } } } } },
};
const errsOf = (v: unknown) => { const e: string[] = []; checkAgainstSchema(doc, responseSchemaOf(doc, 'GET', '/a', 200), v, '/a', e); return e; };

describe('openapi response contract helpers', () => {
  it('accepts a conforming body and reports each kind of drift', () => {
    expect(errsOf({ id: 'x', n: 1, k: 'X', z: null })).toEqual([]);
    expect(errsOf({ n: 1.5, k: 'Q' })).toEqual(['/a.id: required but missing', '/a.n: expected integer', '/a.k: "Q" not in enum X|Y']);
    expect(errsOf({ id: 3 })).toEqual(['/a.id: expected string, got number']);
    expect(errsOf([])).toEqual(['/a: expected object']);
  });
  it('lists operations with no 2xx body schema', () => { expect(operationsWithout2xxSchema(doc)).toEqual(['GET /api/v1/b']); });
});
