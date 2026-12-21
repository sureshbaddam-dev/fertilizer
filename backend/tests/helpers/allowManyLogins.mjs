// Some test files sign in many times from one address (many devices of one shop). The per-address sign-in
// limit (RATE_LIMIT_AUTH_MAX, 30 by default) is raised for that test process only. Import this file before
// any application code. The per-account limit (15) is left as it is; such tests use a new shop per test.
process.env.RATE_LIMIT_AUTH_MAX = '1000';
