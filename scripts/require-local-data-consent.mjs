if (process.env.PROMPTHUB_TEST_REAL_DATA !== '1') {
 console.error('Real-data tests read local AI histories and may print private content. Set PROMPTHUB_TEST_REAL_DATA=1 to opt in.');
 process.exitCode = 1;
}
