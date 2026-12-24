// The loader has already mapped jemalloc for Node. Keep it out of child processes.
function stripJemallocPreload(env) {
  if (!env.LD_PRELOAD?.includes('libjemalloc')) return;

  const remaining = env.LD_PRELOAD.split(/[:\s]+/).filter(entry => entry && !entry.includes('libjemalloc'));
  if (remaining.length) env.LD_PRELOAD = remaining.join(':');
  else delete env.LD_PRELOAD;
}

stripJemallocPreload(process.env);
module.exports = { stripJemallocPreload };
