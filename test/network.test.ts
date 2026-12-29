import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';

import { Config, getConfig } from '../lib/config';
import { NetworkStack } from '../lib/network';

function buildNetworkStack(stage: string): Template {
  const app = new cdk.App();

  const config: Config = getConfig(stage);
  const serviceName = `decidim`;

  const env = {
    account: config.aws.accountId,
    region: config.aws.region,
  };

  const network = new NetworkStack(app, `${stage}${serviceName}NetworkStack`, {
    stage,
    env,
    serviceName,
    vpc: config.vpc,
  });

  return Template.fromStack(network);
}

test('NetworkStack Created', () => {
  const template = buildNetworkStack('staging');

  // Assert the template matches the snapshot.
  expect(template.toJSON()).toMatchSnapshot();
});

test('staging has no SES endpoint', () => {
  const template = buildNetworkStack('staging');

  template.resourceCountIs('AWS::EC2::VPCEndpoint', 0);
  template.resourceCountIs('AWS::IAM::Policy', 0);
});

test('production sends through the SES endpoint only', () => {
  const template = buildNetworkStack('prd-v032');

  template.resourceCountIs('AWS::EC2::VPCEndpoint', 1);
  const endpointId = Object.keys(template.findResources('AWS::EC2::VPCEndpoint'))[0];
  template.hasResourceProperties('AWS::IAM::Policy', {
    PolicyName: 'prd-v032-ses-smtp-send-through-endpoint',
    Users: ['ses-decidim-ap-northeast-1'],
    PolicyDocument: {
      Statement: [
        Match.objectLike({
          Action: 'ses:SendRawEmail',
          Effect: 'Allow',
          Condition: { StringEquals: { 'aws:SourceVpce': { Ref: endpointId } } },
        }),
      ],
    },
  });
});
