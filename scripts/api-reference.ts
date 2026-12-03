/**
 * Generates docs/API.md, the reference for the UDO types, from src/types.ts.
 *
 *   pnpm docs:api          write docs/API.md
 *   pnpm docs:api --check  exit 1 if docs/API.md is out of date
 *
 * Uses the TypeScript compiler API (already a dev dependency) rather than a
 * documentation framework, so the output is one small, stable Markdown file
 * that can be committed and reviewed like any other doc.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourcePath = resolve(root, 'src/types.ts');
const outPath = resolve(root, 'docs/API.md');

const schema = JSON.parse(readFileSync(resolve(root, 'schema/udo-v1.schema.json'), 'utf8'));

/**
 * Where each interface's properties live in the JSON schema. A property with
 * no JSDoc in src/types.ts falls back to the schema's description, so the
 * reference never drifts from the validation authority's wording.
 */
const schemaProps: Record<string, Record<string, { description?: string }> | undefined> = {
  UdoDocument: schema.properties,
  UdoField: schema.$defs.field.properties,
  UdoRelationship: schema.$defs.relationship.properties,
  UdoIndex: schema.properties.indexes.items.properties,
  UdoFormView: schema.$defs.formView.properties,
  UdoTableView: schema.$defs.tableView.properties,
  UdoCardView: schema.$defs.cardView.properties,
  UdoNav: schema.properties.nav.properties,
  UdoReference: schema.properties.reference.properties,
  UdoTenant: schema.properties.tenant.oneOf.find((o: { type?: string }) => o.type === 'object')?.properties,
  UdoAppend: schema.properties.appends.patternProperties['^[a-z][a-z0-9_]*$'].properties,
  UdoScalarValue: schema.$defs.value.oneOf[0].properties,
  UdoListValue: schema.$defs.value.oneOf[1].properties,
  UdoObjectValue: schema.$defs.value.oneOf[2].properties,
};

const source = ts.createSourceFile(
  sourcePath,
  readFileSync(sourcePath, 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);

/** The JSDoc text attached to a node, flattened to one paragraph. */
function docOf(node: ts.Node): string {
  const docs = (node as { jsDoc?: ts.JSDoc[] }).jsDoc ?? [];
  return docs
    .map((d) => (typeof d.comment === 'string' ? d.comment : ts.getTextOfJSDocComment(d.comment) ?? ''))
    .join('\n\n')
    .trim();
}

/** Normalise whitespace in a type's source text so it fits a table cell. */
function typeText(node: ts.Node | undefined): string {
  if (!node) return 'unknown';
  return node.getText(source).replace(/\s+/g, ' ').replace(/\{ /g, '{ ').trim();
}

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n+/g, ' ');
}

function membersTable(owner: string, members: ts.NodeArray<ts.TypeElement>): string[] {
  const rows = ['| Property | Type | Required | Description |', '| --- | --- | --- | --- |'];
  for (const m of members) {
    if (!ts.isPropertySignature(m)) continue;
    const name = m.name.getText(source);
    rows.push(
      `| \`${name}\` | \`${cell(typeText(m.type))}\` | ${m.questionToken ? 'no' : 'yes'} | ${cell(docOf(m) || (schemaProps[owner]?.[name]?.description ?? ''))} |`,
    );
  }
  return rows;
}

const out: string[] = [
  '# UDO type reference',
  '',
  '<!-- Generated from src/types.ts by `pnpm docs:api`. Do not edit by hand. -->',
  '',
  'The TypeScript types that mirror the UDO v1 JSON schema',
  '(`schema/udo-v1.schema.json`). The schema is the validation authority; these',
  'types are what the generators read. See `docs/SPEC.md` for the meaning of each',
  'construct and what every generator does with it.',
  '',
];

for (const stmt of source.statements) {
  const exported = ts.canHaveModifiers(stmt)
    && ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  if (!exported) continue;

  if (ts.isInterfaceDeclaration(stmt)) {
    out.push(`## \`${stmt.name.text}\``, '');
    const doc = docOf(stmt);
    if (doc) out.push(doc, '');
    out.push(...membersTable(stmt.name.text, stmt.members), '');
  } else if (ts.isTypeAliasDeclaration(stmt)) {
    out.push(`## \`${stmt.name.text}\``, '');
    const doc = docOf(stmt);
    if (doc) out.push(doc, '');
    out.push('```ts', `type ${stmt.name.text} = ${stmt.type.getText(source)};`, '```', '');
  }
}

const contents = out.join('\n').replace(/\n+$/, '\n');

if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = readFileSync(outPath, 'utf8');
  } catch {
    // missing counts as stale
  }
  if (current !== contents) {
    console.error('docs/API.md is out of date. Run `pnpm docs:api`.');
    process.exit(1);
  }
  console.log('docs/API.md is up to date.');
} else {
  writeFileSync(outPath, contents, 'utf8');
  console.log(`Wrote ${outPath}`);
}
