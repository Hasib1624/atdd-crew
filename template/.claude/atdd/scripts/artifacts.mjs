// Where a story's run artifacts (log, token usage, evidence) live: features/<story file name>/ at the root of the main
// checkout, also when the session runs in a linked worktree, so removing the worktree loses nothing. They only help to
// debug how a session went, so git ignores the folder.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

function mainRoot(root) {
  const r = spawnSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'], { encoding: 'utf8' });
  const [gitDir, common, top] = r.status === 0 ? r.stdout.trim().split(/\r?\n/) : [];
  // Only a linked worktree has a git dir of its own beside the common one; a bare repo has no checkout to use.
  if (!top || gitDir === common || basename(common) !== '.git') return root;
  return join(dirname(common), relative(realpathSync(top), realpathSync(root)));
}

/** The folder of a story, e.g. features/007-checkout for 007-checkout.md: `rel` for messages, `dir` on disk. */
export function artifacts(root, storyFile) {
  const rel = `features/${basename(storyFile, '.md')}`;
  return { rel, dir: join(mainRoot(root), rel) };
}

export function createArtifacts(dir) {
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
}
