// Which combos of a matrix to run, from the command line. Shared by run.mjs
// (Vite) and next/run.mjs.
//
//   node run.mjs                  every combo
//   node run.mjs v6:oxc v5:babel  only these
//   node run.mjs --shard=2/8      the second of eight parts of the matrix
//
// CI runs every part in a job of its own, in parallel. The parts are computed
// from the matrix, not listed in the workflow, so a new combo always runs.

/** The combos to run. Exits if there are none, so a typo can't pass as success. */
export function selectCombos(all, idOf, argv = process.argv.slice(2)) {
  const fail = (message) => {
    console.error(message);
    process.exit(2);
  };
  const wanted = argv.filter((arg) => !arg.startsWith("--"));
  let combos = wanted.length ? all.filter((c) => wanted.includes(idOf(c))) : all;
  for (const option of argv.filter((arg) => arg.startsWith("--"))) {
    const [part, parts] = (/^--shard=(\d+)\/(\d+)$/.exec(option) ?? []).slice(1).map(Number);
    if (!(part >= 1 && part <= parts)) fail(`Bad option ${option}. Expected --shard=<part>/<parts>, such as --shard=1/8.`);
    // Every nth, not n in a row: neighbours take about as long as each other.
    combos = combos.filter((_, i) => i % parts === part - 1);
  }
  if (!combos.length) {
    fail(`No combos matched ${JSON.stringify(argv)}. Valid: ${all.map(idOf).join(", ")}`);
  }
  return combos;
}
