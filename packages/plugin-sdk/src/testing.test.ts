import { describePluginStoreContract, memoryPluginStore } from './testing';

describePluginStoreContract('memory', () => memoryPluginStore());
