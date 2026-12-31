import assert from 'node:assert/strict';
import { test } from 'node:test';
import { silentLogger } from '@mempengy/hub-sdk/context';
import createProvisioner from '../src/index.js';

const context = { configDir: '/tmp', logger: silentLogger, fetch, render: (value: string) => value };

test('requires a dedicated connector and image version', () => {
  assert.throws(() => createProvisioner({ region: 'us-east-1', tableName: 'table', imageIdentifier: 'image', imageVersion: '1' }, context), /egressConnector/);
  assert.throws(
    () => createProvisioner({ region: 'us-east-1', tableName: 'table', imageIdentifier: 'image', egressConnector: 'connector' }, context),
    /imageVersion/
  );
});

test('rejects invalid maximum lifetimes', () => {
  const options = {
    region: 'us-east-1',
    tableName: 'table',
    imageIdentifier: 'image',
    imageVersion: '1',
    egressConnector: 'connector',
    outgoingProxy: 'http://10.40.0.10:3128'
  };
  assert.throws(() => createProvisioner({ ...options, maximumDurationSeconds: 28801 }, context), /maximumDurationSeconds/);
  const provisioner = createProvisioner(options, context);
  assert.deepEqual(provisioner.serves({ id: 'home', name: 'home', path: '/home', access: 'read-write' }), {
    mount: false,
    stage: false,
    scoped: false,
    enforcesReadOnly: false,
    reason: 'MicroVM provisioner does not attach shared locations.'
  });
});

test('starts and releases a VM without storing the join token', async () => {
  const operations: { name: string; input: Record<string, unknown> }[] = [];
  let item: Record<string, unknown> | undefined;
  const provisioner = createProvisioner(
    {
      region: 'us-east-1',
      tableName: 'table',
      imageIdentifier: 'image',
      imageVersion: '1',
      egressConnector: 'connector',
      outgoingProxy: 'http://10.40.0.10:3128'
    },
    {
      ...context,
      fetch: async (input, init) => {
        assert.equal(String(input), 'https://example.lambda-microvm.us-east-1.on.aws/bootstrap');
        assert.equal(new Headers(init?.headers).get('X-aws-proxy-auth'), 'bootstrap-auth');
        assert.equal(JSON.parse(String(init?.body)).joinToken, 'join-secret');

        return new Response(null, { status: 204 });
      }
    }
  );
  Object.defineProperty(provisioner, 'dynamo', {
    value: {
      send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        operations.push({ name: command.constructor.name, input: command.input });
        if (command.constructor.name === 'PutItemCommand') {
          item = command.input['Item'] as Record<string, unknown>;
        }

        if (command.constructor.name === 'GetItemCommand') {
          return { Item: item };
        }

        if (command.constructor.name === 'UpdateItemCommand' && item) {
          const values = command.input['ExpressionAttributeValues'] as Record<string, unknown>;
          item = { ...item, state: values[':running'] ?? values[':stopping'] ?? values[':stopped'], ...(values[':id'] ? { microvmId: values[':id'] } : {}) };
        }

        return {};
      }
    }
  });
  Object.defineProperty(provisioner, 'lambda', {
    value: {
      send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        operations.push({ name: command.constructor.name, input: command.input });
        switch (command.constructor.name) {
          case 'RunMicrovmCommand':
            return { microvmId: 'vm-1', endpoint: 'example.lambda-microvm.us-east-1.on.aws' };
          case 'GetMicrovmCommand':
            return { state: 'RUNNING' };
          case 'CreateMicrovmAuthTokenCommand':
            return { authToken: { 'X-aws-proxy-auth': 'bootstrap-auth' } };
          default:
            return {};
        }
      }
    }
  });
  const handle = await provisioner.spawn({
    runtimeId: 'lease-1',
    user: { id: 'user', groups: [], attributes: {} },
    projectId: 'project',
    workspace: { path: '/workspace' },
    locations: [],
    env: { PENGY_HUB_URL: 'https://hub.example', PENGY_JOIN_TOKEN: 'join-secret' }
  });
  assert.deepEqual(handle, { runtimeId: 'lease-1', providerId: 'vm-1' });
  const launch = operations.find(({ name }) => name === 'RunMicrovmCommand');
  assert.deepEqual(launch?.input['egressNetworkConnectors'], ['connector']);
  assert.equal(JSON.stringify(operations).includes('join-secret'), false);
  await provisioner.stop(handle);
  assert.ok(operations.some(({ name, input }) => name === 'TerminateMicrovmCommand' && input['microvmIdentifier'] === 'vm-1'));
});

test('release recovers a launch response lost before the VM identifier was stored', async () => {
  const launchRequest = {
    imageIdentifier: 'image',
    imageVersion: '1',
    egressNetworkConnectors: ['connector'],
    maximumDurationInSeconds: 3600,
    logging: { disabled: {} },
    clientToken: 'stable-token'
  };
  const operations: string[] = [];
  const provisioner = createProvisioner(
    {
      region: 'us-east-1',
      tableName: 'table',
      imageIdentifier: 'image',
      imageVersion: '1',
      egressConnector: 'connector',
      outgoingProxy: 'http://10.40.0.10:3128'
    },
    context
  );
  Object.defineProperty(provisioner, 'dynamo', {
    value: {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'GetItemCommand') {
          return {
            Item: { runtimeId: { S: 'lease-1' }, request: { S: JSON.stringify(launchRequest) }, state: { S: 'starting' }, createdAt: { N: String(Date.now()) } }
          };
        }

        return {};
      }
    }
  });
  Object.defineProperty(provisioner, 'lambda', {
    value: {
      send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        operations.push(command.constructor.name);
        if (command.constructor.name === 'RunMicrovmCommand') {
          assert.deepEqual(command.input, launchRequest);

          return { microvmId: 'vm-1' };
        }

        assert.equal(command.input['microvmIdentifier'], 'vm-1');

        return {};
      }
    }
  });
  await provisioner.stop({ runtimeId: 'lease-1', providerId: 'lease-1' });
  assert.deepEqual(operations, ['RunMicrovmCommand', 'TerminateMicrovmCommand']);
});

test('a failed termination is not recorded as stopped', async () => {
  const updates: string[] = [];
  const provisioner = createProvisioner(
    {
      region: 'us-east-1',
      tableName: 'table',
      imageIdentifier: 'image',
      imageVersion: '1',
      egressConnector: 'connector',
      outgoingProxy: 'http://10.40.0.10:3128'
    },
    context
  );
  Object.defineProperty(provisioner, 'dynamo', {
    value: {
      send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        if (command.constructor.name === 'GetItemCommand') {
          return {
            Item: { runtimeId: { S: 'lease-1' }, request: { S: '{}' }, state: { S: 'running' }, microvmId: { S: 'vm-1' }, createdAt: { N: String(Date.now()) } }
          };
        }

        const values = command.input['ExpressionAttributeValues'] as Record<string, unknown>;
        updates.push(Object.keys(values).join(','));

        return {};
      }
    }
  });
  Object.defineProperty(provisioner, 'lambda', {
    value: {
      send: async () => {
        throw new Error('unavailable');
      }
    }
  });
  await assert.rejects(() => provisioner.stop({ runtimeId: 'lease-1', providerId: 'vm-1' }), /unavailable/);
  assert.deepEqual(updates, [':stopping']);
});

test('reconciliation retries records already marked stopping', async () => {
  const provisioner = createProvisioner(
    { region: 'us-east-1', tableName: 'table', imageIdentifier: 'image', imageVersion: '1', egressConnector: 'connector', outgoingProxy: 'http://10.40.0.10:3128' }, context
  );
  const item = { runtimeId: { S: 'lease-1' }, request: { S: '{}' }, state: { S: 'stopping' }, microvmId: { S: 'vm-1' }, createdAt: { N: String(Date.now()) } };
  let terminated = false;
  Object.defineProperty(provisioner, 'dynamo', { value: { send: async (command: { constructor: { name: string } }) => {
    if (command.constructor.name === 'ScanCommand') return { Items: [item] };
    if (command.constructor.name === 'GetItemCommand') return { Item: item };
    return {};
  } } });
  Object.defineProperty(provisioner, 'lambda', { value: { send: async (command: { constructor: { name: string } }) => {
    if (command.constructor.name === 'TerminateMicrovmCommand') terminated = true;
    return {};
  } } });
  const reconcile = Reflect.get(provisioner, 'reconcileStopping');
  await reconcile.call(provisioner);
  assert.equal(terminated, true);
});
