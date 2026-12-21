/** Import first: keeps test runs out of the user's log files. */
process.env.LOG_LEVEL = 'error';
delete process.env.DEFAULT_PROVIDER_ORDER;
delete process.env.QUOTA_COOLDOWN_MINUTES;
delete process.env.WIB_SELECTORS;
