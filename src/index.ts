import { createHash } from 'node:crypto';
import { DynamoDBClient, GetItemCommand, PutItemCommand, ScanCommand, UpdateItemCommand, type AttributeValue } from '@aws-sdk/client-dynamodb';
import {
  CreateMicrovmAuthTokenCommand,
  GetMicrovmCommand,
  LambdaMicrovmsClient,
  RunMicrovmCommand,
  TerminateMicrovmCommand,
  type RunMicrovmRequest
} from '@aws-sdk/client-lambda-microvms';
import { ModuleConfigError, ProvisionError } from '@mempengy/hub-sdk/errors';
import type { ModuleContext } from '@mempengy/hub-sdk/context';
import type { Provisioner, RuntimeHandle, RuntimeStatus, SpawnRequest } from '@mempengy/hub-sdk/provisioner';

export const apiVersion = 1;

interface Options {
  region: string;
  tableName: string;
  imageIdentifier: string;
  imageVersion: string;
  egressConnector: string;
  outgoingProxy: string;
  maximumDurationSeconds: number;
}

interface RecordOfRuntime {
  runtimeId: string;
  request: RunMicrovmRequest;
  createdAt: number;
  state: 'starting' | 'running' | 'stopping' | 'stopped';
  microvmId?: string;
}

function optionsOf(value: unknown): Options {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ModuleConfigError('MicroVM provisioner options are required.');
  }

  const input = value as Record<string, unknown>;
  for (const key of ['region', 'tableName', 'imageIdentifier', 'imageVersion', 'egressConnector', 'outgoingProxy']) {
    if (typeof input[key] !== 'string' || !(input[key] as string).trim()) {
      throw new ModuleConfigError(`MicroVM provisioner requires ${key}.`);
    }
  }

  const maximumDurationSeconds = input['maximumDurationSeconds'] ?? 3600;
  if (
    typeof maximumDurationSeconds !== 'number' ||
    !Number.isInteger(maximumDurationSeconds) ||
    maximumDurationSeconds < 60 ||
    maximumDurationSeconds > 28800
  ) {
    throw new ModuleConfigError('maximumDurationSeconds must be an integer between 60 and 28800.');
  }

  return {
    region: input['region'] as string,
    tableName: input['tableName'] as string,
    imageIdentifier: input['imageIdentifier'] as string,
    imageVersion: input['imageVersion'] as string,
    egressConnector: input['egressConnector'] as string,
    outgoingProxy: input['outgoingProxy'] as string,
    maximumDurationSeconds
  };
}

/** Every launch uses a unique stable token and a request that contains no join credentials. */
function launchRequest(options: Options, runtimeId: string): RunMicrovmRequest {
  return {
    imageIdentifier: options.imageIdentifier,
    imageVersion: options.imageVersion,
    egressNetworkConnectors: [options.egressConnector],
    maximumDurationInSeconds: options.maximumDurationSeconds,
    logging: { disabled: {} },
    clientToken: createHash('sha256').update(runtimeId).digest('hex')
  };
}

function itemOf(item: Record<string, { S?: string; N?: string }> | undefined): RecordOfRuntime | undefined {
  if (!item?.['runtimeId']?.S || !item['request']?.S || !item['createdAt']?.N || !item['state']?.S) {
    return undefined;
  }

  return {
    runtimeId: item['runtimeId'].S,
    request: JSON.parse(item['request'].S) as RunMicrovmRequest,
    createdAt: Number(item['createdAt'].N),
    state: item['state'].S as RecordOfRuntime['state'],
    microvmId: item['microvmId']?.S
  };
}

export class LambdaMicrovmProvisioner implements Provisioner {
  readonly apiVersion = 1;
  private readonly dynamo: DynamoDBClient;
  private readonly lambda: LambdaMicrovmsClient;
  private isReconciling = false;

  constructor(
    private readonly options: Options,
    private readonly context: ModuleContext
  ) {
    this.dynamo = new DynamoDBClient({ region: options.region });
    this.lambda = new LambdaMicrovmsClient({ region: options.region });
    const timer = setInterval(() => {
      if (this.isReconciling) return;
      this.isReconciling = true;
      void this.reconcileStopping()
        .catch(() => this.context.logger.warn('Could not reconcile stopping MicroVMs.'))
        .finally(() => { this.isReconciling = false; });
    }, 60_000);
    timer.unref();
  }

  serves() {
    return { mount: false, stage: false, scoped: false, enforcesReadOnly: false, reason: 'MicroVM provisioner does not attach shared locations.' };
  }

  private async read(runtimeId: string): Promise<RecordOfRuntime | undefined> {
    const result = await this.dynamo.send(
      new GetItemCommand({ TableName: this.options.tableName, Key: { runtimeId: { S: runtimeId } }, ConsistentRead: true })
    );

    return itemOf(result.Item);
  }

  private async prepareLaunch(runtimeId: string): Promise<RecordOfRuntime> {
    const launch = launchRequest(this.options, runtimeId);
    try {
      await this.dynamo.send(
        new PutItemCommand({
          TableName: this.options.tableName,
          ConditionExpression: 'attribute_not_exists(runtimeId)',
          Item: { runtimeId: { S: runtimeId }, request: { S: JSON.stringify(launch) }, createdAt: { N: String(Date.now()) }, state: { S: 'starting' } }
        })
      );
    } catch (error) {
      if ((error as Error).name !== 'ConditionalCheckFailedException') {
        throw error;
      }
    }

    const record = await this.read(runtimeId);
    if (!record || record.state === 'stopping' || record.state === 'stopped' || JSON.stringify(record.request) !== JSON.stringify(launch)) {
      throw new ProvisionError('capacity', 'This MicroVM start is no longer active.');
    }

    return record;
  }

  async spawn(request: SpawnRequest): Promise<RuntimeHandle> {
    if (request.locations.length || request.env['PENGY_PROFILE']) {
      throw new ProvisionError('image', 'MicroVM provisioner does not support locations or profiles.');
    }

    if (!request.env['PENGY_HUB_URL'] || !request.env['PENGY_JOIN_TOKEN']) {
      throw new ProvisionError('image', 'A hub address and join token are required.');
    }

    const record = await this.prepareLaunch(request.runtimeId);
    const started = await this.lambda.send(new RunMicrovmCommand(record.request));
    if (!started.microvmId || !started.endpoint) {
      throw new ProvisionError('capacity', 'MicroVM launch did not return an identifier and endpoint.');
    }

    try {
      await this.dynamo.send(
        new UpdateItemCommand({
          TableName: this.options.tableName,
          Key: { runtimeId: { S: request.runtimeId } },
          UpdateExpression: 'SET microvmId = :id, #state = :running',
          ConditionExpression: '#state = :starting OR (#state = :running AND microvmId = :id)',
          ExpressionAttributeNames: { '#state': 'state' },
          ExpressionAttributeValues: { ':id': { S: started.microvmId }, ':running': { S: 'running' }, ':starting': { S: 'starting' } }
        })
      );
    } catch (error) {
      if ((error as Error).name === 'ConditionalCheckFailedException') {
        await this.terminate(started.microvmId);
      }

      throw error;
    }

    await this.waitForRunning(started.microvmId);
    const auth = await this.lambda.send(
      new CreateMicrovmAuthTokenCommand({ microvmIdentifier: started.microvmId, expirationInMinutes: 1, allowedPorts: [{ port: 8080 }] })
    );
    const token = auth.authToken?.['X-aws-proxy-auth'];
    if (!token) {
      throw new ProvisionError('capacity', 'Could not obtain MicroVM bootstrap authorization.');
    }

    const response = await this.context.fetch(new URL('/bootstrap', `https://${started.endpoint}`), {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', 'X-aws-proxy-auth': token },
      body: JSON.stringify({
        hubUrl: request.env['PENGY_HUB_URL'],
        joinToken: request.env['PENGY_JOIN_TOKEN'],
        workspaceRoot: request.workspace.path,
        outgoingProxy: this.options.outgoingProxy
      })
    });
    if (!response.ok) {
      throw new ProvisionError('capacity', 'MicroVM bootstrap failed.');
    }

    return { runtimeId: request.runtimeId, providerId: started.microvmId };
  }

  private async waitForRunning(microvmId: string): Promise<void> {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      try {
        const response = await this.lambda.send(new GetMicrovmCommand({ microvmIdentifier: microvmId }));
        if (response.state === 'RUNNING') {
          return;
        }

        if (response.state === 'TERMINATING' || response.state === 'TERMINATED') {
          throw new ProvisionError('capacity', 'MicroVM terminated during startup.');
        }
      } catch (error) {
        if ((error as Error).name !== 'ResourceNotFoundException') {
          throw error;
        }
      }

      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    throw new ProvisionError('timeout', 'MicroVM did not start in time.');
  }

  private async terminate(microvmId: string): Promise<void> {
    try {
      await this.lambda.send(new TerminateMicrovmCommand({ microvmIdentifier: microvmId }));
    } catch (error) {
      if ((error as Error).name !== 'ResourceNotFoundException') {
        throw error;
      }
    }
  }

  async stop(handle: RuntimeHandle): Promise<void> {
    const record = await this.read(handle.runtimeId);
    if (!record || record.state === 'stopped') {
      return;
    }

    await this.dynamo.send(
      new UpdateItemCommand({
        TableName: this.options.tableName,
        Key: { runtimeId: { S: handle.runtimeId } },
        UpdateExpression: 'SET #state = :stopping',
        ConditionExpression: 'attribute_exists(runtimeId)',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':stopping': { S: 'stopping' } }
      })
    );
    let microvmId = record.microvmId;
    // A lost launch response can be recovered by replaying exactly the same non-secret request.
    if (!microvmId && Date.now() - record.createdAt < ((record.request.maximumDurationInSeconds ?? 28800) + 300) * 1000) {
      microvmId = (await this.lambda.send(new RunMicrovmCommand(record.request))).microvmId;
      if (!microvmId) {
        throw new Error('Could not recover the MicroVM identifier.');
      }
    }

    if (!microvmId) {
      throw new Error('MicroVM launch outcome is unknown and requires reconciliation.');
    }

    await this.terminate(microvmId);

    await this.dynamo.send(
      new UpdateItemCommand({
        TableName: this.options.tableName,
        Key: { runtimeId: { S: handle.runtimeId } },
        UpdateExpression: 'SET #state = :stopped, expiresAt = :expires',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':stopped': { S: 'stopped' }, ':expires': { N: String(Math.floor(Date.now() / 1000) + 86400) } }
      })
    );
  }

  async status(handle: RuntimeHandle): Promise<RuntimeStatus> {
    const record = await this.read(handle.runtimeId);
    if (!record || record.state === 'stopped' || record.state === 'stopping') {
      return 'stopped';
    }

    if (!record.microvmId) {
      return 'starting';
    }

    try {
      const vm = await this.lambda.send(new GetMicrovmCommand({ microvmIdentifier: record.microvmId }));

      if (vm.state === 'RUNNING') {
        return 'running';
      }

      if (vm.state === 'PENDING') {
        return 'starting';
      }

      return 'stopped';
    } catch (error) {
      if ((error as Error).name === 'ResourceNotFoundException') {
        return 'stopped';
      }

      throw error;
    }
  }

  private async reconcileStopping(): Promise<void> {
    let next: Record<string, AttributeValue> | undefined;
    do {
      const page = await this.dynamo.send(new ScanCommand({
        TableName: this.options.tableName,
        ExclusiveStartKey: next,
        ConsistentRead: true,
        FilterExpression: '#state = :stopping',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':stopping': { S: 'stopping' } }
      }));
      for (const item of page.Items ?? []) {
        const record = itemOf(item);
        if (record?.state === 'stopping') {
          try {
            await this.stop({ runtimeId: record.runtimeId, providerId: record.microvmId ?? record.runtimeId });
          } catch {
            this.context.logger.warn('Could not terminate a MicroVM; cleanup will be retried.');
          }
        }
      }
      next = page.LastEvaluatedKey;
    } while (next);
  }

  async list(): Promise<RuntimeHandle[]> {
    const result: RuntimeHandle[] = [];
    let next: Record<string, AttributeValue> | undefined;
    do {
      const page = await this.dynamo.send(new ScanCommand({ TableName: this.options.tableName, ExclusiveStartKey: next, ConsistentRead: true }));
      for (const item of page.Items ?? []) {
        const record = itemOf(item);
        if (record && record.state !== 'stopped') {
          result.push({ runtimeId: record.runtimeId, providerId: record.microvmId ?? record.runtimeId });
        }
      }

      next = page.LastEvaluatedKey;
    } while (next);

    return result;
  }
}

export default function createProvisioner(options: unknown, context: ModuleContext): Provisioner {
  return new LambdaMicrovmProvisioner(optionsOf(options), context);
}
