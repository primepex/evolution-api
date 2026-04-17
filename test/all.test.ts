import './fetchLatestWaWebVersion.test';
import { runAll } from './harness';

runAll().catch((error) => {
  console.error(error);
  process.exit(1);
});
