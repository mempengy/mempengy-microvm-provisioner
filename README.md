# Mempengy Lambda MicroVM provisioner

An external Mempengy `apiVersion: 1` provisioner using AWS Lambda MicroVMs. It starts an ephemeral agent on demand and terminates it when Mempengy releases the lease. It does not suspend VMs or persist workspaces: work that must survive must already be saved outside the VM by Mempengy.

**Status: unverified on AWS.** The derived image, snapshot-compatible OpenSSL, private DNS/TLS path, isolation and recovery have not been tested in a live MicroVM. Do not use this for untrusted workloads until those checks pass.

## Install

Use Node.js 22 or newer and a server compatible with `@mempengy/hub-sdk` 0.1.x. This package is not yet published; build a tarball and install it into a directory the server's external module loader can read:

```sh
npm ci
npm test
npm pack
npm install --prefix /opt/mempengy/modules ./mempengy-provisioner-lambda-microvm-0.1.0.tgz
```

Set `modulesDir` to `/opt/mempengy/modules/node_modules` in the Hub configuration and permit this module in `modules.allow` if an allowlist is configured. Keep the configuration directory separate from the server's bundled module directory, as required by the module loader. The module is trusted server-side code.

```yaml
compute:
  provisioner: module
  module: '@mempengy/provisioner-lambda-microvm'
  hubUrl: 'https://hub.example.com'
  options:
    region: us-east-1
    tableName: mempengy-microvm-runtimes
    imageIdentifier: '<microvm-image-arn>'
    imageVersion: '1'
    egressConnector: '<private-egress-connector-arn>'
    outgoingProxy: 'http://10.40.0.10:3128'
    maximumDurationSeconds: 3600
```

Each VM uses the configured image version, connector and proxy. `maximumDurationSeconds` defaults to 3,600 and must be between 60 and 28,800. The module refuses shared locations and profiles; the workspace is disposable. It does not give the MicroVM an AWS execution role. AWS's image sizing determines CPU and memory.

Create a dedicated DynamoDB table with string partition key `runtimeId` and TTL attribute `expiresAt`. Grant the server role only the required DynamoDB `GetItem`, `PutItem`, `UpdateItem` and `Scan` actions on this table and the Lambda MicroVM permissions needed for run, get, terminate, create an auth token, use the image and pass the connector. Do not give those permissions to the MicroVM. Use IAM roles instead of static access keys. The published SDK is installed as a dependency; because the server may bundle another copy of the SDK, verify how its adapter handles `ProvisionError` across package instances. Operation failures still propagate even if a typed error is not recognized.

The module writes a non-secret launch intent keyed by the lease ID before calling AWS, with an idempotency token derived from that ID. The VM ID is stored on success. The join token is sent over the AWS-authenticated HTTPS endpoint, scoped to bootstrap port 8080, and is not stored in the mapping or passed on a command line. Release identifies and terminates the VM. Stopping records are retried periodically while the server runs; DynamoDB TTL only deletes records after successful termination and is not VM cleanup.

A crash or prolonged AWS/DynamoDB outage can leave an uncertain launch or an orphan whose ID is unknown. Recovery replays the non-secret launch request with the same idempotency token while it is recent, but AWS's token retention and interrupted-launch behavior must be verified. Older unknown outcomes are retained for manual reconciliation. A maximum VM lifetime limits cost; it does not guarantee immediate cleanup. Monitor stopping records and failed releases. Never delete VMs just because they share an image.

## Network and secrets

The connector is mandatory; never launch with default public egress. Configure the connector security group and subnet to permit only the control-plane HTTPS endpoint and restricted HTTP CONNECT proxy. The proxy must validate destinations, reject private, loopback, link-local and metadata addresses, and defend against DNS rebinding. The current AWS stack design has an isolated VPC, DNS Firewall and proxy; those resources are not created here.

The agent must resolve `hubUrl` to the private host address while preserving the public hostname for TLS verification. A DNS Firewall that blocks every query prevents normal hostname resolution. Supply a tested narrowly scoped DNS solution, such as an exact host record and a narrow DNS Firewall allow rule, without allowing attacker-controlled DNS labels. Do not disable TLS validation. Verify routing, metadata denial, DNS tunneling, direct internet, IPv6, proxy bypass and allowed package/Git traffic on AWS before using untrusted code. The provisioner assumes that connector and proxy policies are already enforced; it cannot prove them by inspecting an ARN.

## Build the MicroVM image

The existing Mempengy server image contains the agent binary. `image/Dockerfile.template` derives from its immutable digest, adds `image/bootstrap.mjs`, disables the inherited control-plane health check and starts bootstrap. The bootstrap starts `/app/apps/server/dist/index.js container` after receiving a scoped AWS-authenticated request. Image builds require an ARM64 Linux source image accessible to the AWS build infrastructure: a public registry image or a same-account ECR image with the appropriate build-role permissions. The source image must retain the expected `/app` layout, `node`, user 1001 and writable paths.

AWS builds a MicroVM image from a ZIP in S3, runs the Dockerfile and snapshots its initialized process. Existing Node/OpenSSL libraries must be verified snapshot-compatible, including AWS's requirements for patched OpenSSL; do not assume the existing Debian image qualifies. Verify native modules and architecture. See [AWS MicroVM images](https://docs.aws.amazon.com/lambda/latest/dg/microvms-images.html) and [snapshot compatibility](https://docs.aws.amazon.com/lambda/latest/dg/microvms-images-snapshots.html).

The manual **Build MicroVM image** workflow accepts a digest-pinned source image and requires explicit confirmation that its snapshot compatibility was assessed. Configure a GitHub environment named `microvm-image` with these variables:

| Variable | Purpose |
| --- | --- |
| `AWS_REGION` | AWS region with MicroVM support |
| `AWS_GITHUB_ROLE_ARN` | OIDC role assumed by GitHub Actions |
| `MICROVM_BUILD_ROLE_ARN` | Role Lambda assumes to read the S3 artifact and pull the image |
| `MICROVM_BASE_IMAGE_ARN` | AWS-managed MicroVM base-image ARN in that region |
| `MICROVM_ARTIFACT_BUCKET` | S3 bucket for the ZIP build artifact |

Configure the GitHub OIDC trust policy for this repository and environment. The GitHub role needs S3 upload, image create/get and permission to pass the build role. The build role needs S3 read, build-log permissions and, for private ECR, image-pull permissions. Scope policies and bucket access to these resources. The workflow creates a new image per run, polls for completion and prints its ARN and version. Image snapshots and S3 artifacts incur charges; image snapshots have a one-week minimum retention. Delete old images and artifacts according to an operator-defined retention policy. No resources or AWS roles are provisioned automatically by this repository.

## Development

```sh
npm ci
npm test
npm pack --dry-run
```

Tests use mocked AWS clients; they do not prove deployment, isolation, startup, reconnection or cleanup on AWS. Before rollout, run an isolated real-AWS test covering token delivery, concurrent starts, process and host restart, failed DynamoDB writes, lost launch responses, repeated release, expired tokens, proxy/DNS bypass and termination. The CI image workflow is manual and does not perform that integration test.
