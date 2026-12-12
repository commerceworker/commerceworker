import { smoke } from './smoke.ts';

export default {
  async test(): Promise<void> {
    const passed = await smoke();
    for (const line of passed) console.log(`ok  ${line}`);
    console.log('dist smoke passed on workerd');
  },
};
