import { appendFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { CreateMicrovmImageCommand, GetMicrovmImageCommand, LambdaMicrovmsClient } from '@aws-sdk/client-lambda-microvms';

const { AWS_REGION, BUILD_ROLE_ARN, BASE_IMAGE_ARN, ARTIFACT_URI, IMAGE_NAME, GITHUB_OUTPUT } = process.env;
if (![AWS_REGION, BUILD_ROLE_ARN, BASE_IMAGE_ARN, ARTIFACT_URI, IMAGE_NAME].every(Boolean)) {
  throw new Error('AWS_REGION, BUILD_ROLE_ARN, BASE_IMAGE_ARN, ARTIFACT_URI and IMAGE_NAME are required.');
}
const client = new LambdaMicrovmsClient({ region: AWS_REGION });
const created = await client.send(new CreateMicrovmImageCommand({
  name: IMAGE_NAME,
  baseImageArn: BASE_IMAGE_ARN,
  buildRoleArn: BUILD_ROLE_ARN,
  codeArtifact: { uri: ARTIFACT_URI },
  cpuConfigurations: [{ architecture: 'ARM_64' }],
  resources: [{ minimumMemoryInMiB: 512 }],
  clientToken: IMAGE_NAME
}));
if (!created.imageArn) throw new Error('AWS did not return an image ARN.');
console.log(`Created image ${created.imageArn}; waiting for the snapshot.`);
const deadline = Date.now() + 30 * 60_000;
while (Date.now() < deadline) {
  const image = await client.send(new GetMicrovmImageCommand({ imageIdentifier: created.imageArn }));
  if (image.state === 'CREATED' && image.latestActiveImageVersion) {
    const outputs = `image_arn=${created.imageArn}\nimage_version=${image.latestActiveImageVersion}\n`;
    console.log(outputs);
    if (GITHUB_OUTPUT) await appendFile(GITHUB_OUTPUT, outputs);
    process.exit(0);
  }
  if (image.state === 'CREATE_FAILED') throw new Error(`MicroVM image build failed: ${image.stateReason ?? 'see AWS build logs'}`);
  await setTimeout(10_000);
}
throw new Error(`Timed out waiting for ${created.imageArn}; inspect its state in AWS.`);
