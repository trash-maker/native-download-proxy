// Conventional Commits: https://www.conventionalcommits.org/
// <type>(<scope>)!: <subject>
export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    // Scopes are optional; unknown ones only warn.
    'scope-enum': [1, 'always', ['core', 'sw', 'angular', 'react', 'cli', 'e2e', 'test', 'docs', 'build', 'ci', 'deps', 'release']],
    'body-max-line-length': [1, 'always', 100],
    'footer-max-line-length': [0],
  },
};
