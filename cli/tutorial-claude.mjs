#!/usr/bin/env node
// Stands in for `claude` while `crew tutorial` runs (CREW_CLAUDE), so nothing in it can reach the real
// one: it has no sessions, and it answers no questions.
if (process.argv[2] === 'agents') console.log('[]');
else {
  console.error('the tutorial does not use Claude');
  process.exit(1);
}
