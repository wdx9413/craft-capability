import { contractGroups } from './business-contracts.ts';

export function findContracts(files) {
  const { groups, partial } = contractGroups(files);
  const links = groups.filter(({ refs }) =>
    refs.some((row) => row.changed) &&
    refs.some((row) => row.repo !== refs[0].repo || row.index !== refs[0].index))
    .map(({ kind, refs }) => ({ kind, refs }));
  return { links, partial };
}
