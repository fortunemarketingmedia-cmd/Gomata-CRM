/** A versioned, forward-only schema migration. Statements run in order inside one transaction. */
export type Migration = {
  /** Zero-padded, sortable version, e.g. "002". Never reuse or renumber a version. */
  version: string;
  name: string;
  statements: string[];
};
