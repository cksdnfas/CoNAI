export interface TaxonomyHierarchyNodeRow {
  id: number;
  node_key: string;
}

function resolveTaxonomyParentKeyFromNodeKey(nodeKey: string, nodeKeySet: Set<string>): string | null {
  const parts = nodeKey.split('__');

  for (let length = parts.length - 1; length > 0; length -= 1) {
    const candidate = parts.slice(0, length).join('__');
    if (nodeKeySet.has(candidate)) {
      return candidate;
    }
  }

  return null;
}

export function buildTaxonomyParentKeyByKey<TNode extends TaxonomyHierarchyNodeRow>(rows: TNode[]): Map<string, string> {
  const nodeKeySet = new Set(rows.map((row) => row.node_key));
  const parentKeyByKey = new Map<string, string>();

  for (const row of rows) {
    const parentKey = resolveTaxonomyParentKeyFromNodeKey(row.node_key, nodeKeySet);
    if (parentKey) {
      parentKeyByKey.set(row.node_key, parentKey);
    }
  }

  return parentKeyByKey;
}
