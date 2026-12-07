import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';

import { Config, getConfig } from '../lib/config';
import { CloudFrontStack } from '../lib/cloudfront';

function buildCloudFrontStack(stage: string, overrides: Partial<Config> = {}) {
  const app = new cdk.App();
  const config: Config = { ...getConfig(stage), ...overrides };
  const serviceName = `decidim`;

  const cloudfront = new CloudFrontStack(app, `${stage}${serviceName}CloudFrontStack`, {
    stage,
    serviceName,
    env: { account: config.aws.accountId, region: 'us-east-1' },
    domain: config.domain,
    certificateArn: config.cloudfrontCertificate,
    s3BucketName: `${config.s3Bucket}-bucket`,
    signUpCaptcha: config.signUpCaptcha,
  });

  return Template.fromStack(cloudfront);
}

const normalizedSystemPath = Match.objectLike({
  OrStatement: {
    Statements: [
      Match.objectLike({
        ByteMatchStatement: Match.objectLike({
          SearchString: '/system',
          PositionalConstraint: 'EXACTLY',
          TextTransformations: [
            { Priority: 0, Type: 'URL_DECODE' },
            { Priority: 1, Type: 'NORMALIZE_PATH' },
            { Priority: 2, Type: 'LOWERCASE' },
          ],
        }),
      }),
      Match.objectLike({
        ByteMatchStatement: Match.objectLike({
          SearchString: '/system/',
          PositionalConstraint: 'STARTS_WITH',
        }),
      }),
    ],
  },
});

const hostIs = (host: string) =>
  Match.objectLike({ ByteMatchStatement: Match.objectLike({ SearchString: host }) });

test('既定のビヘイビアは CloudFront のヘッダーもオリジンに送る', () => {
  const prd = buildCloudFrontStack('prd-v032');
  prd.hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: Match.objectLike({
      DefaultCacheBehavior: Match.objectLike({
        OriginRequestPolicyId: '33f36d7e-f396-46d9-90e0-52428a34d9dc',
      }),
    }),
  });
});

test('decidim-packs は Host と利用者の IP をオリジンに送る', () => {
  const prd = buildCloudFrontStack('prd-v032');
  prd.hasResourceProperties('AWS::CloudFront::OriginRequestPolicy', {
    OriginRequestPolicyConfig: {
      Name: 'prd-v032-decidim-packs',
      HeadersConfig: {
        HeaderBehavior: 'whitelist',
        Headers: ['Host', 'CloudFront-Viewer-Address'],
      },
      QueryStringsConfig: { QueryStringBehavior: 'none' },
      CookiesConfig: { CookieBehavior: 'none' },
    },
  });
  prd.hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: Match.objectLike({
      CacheBehaviors: Match.arrayWith([
        Match.objectLike({
          PathPattern: 'decidim-packs/*',
          OriginRequestPolicyId: { Ref: Match.stringLikeRegexp('PacksOriginRequestPolicy') },
        }),
      ]),
    }),
  });
});

test('崩れた絞り込みパラメータの URL を最初のルールでブロックする', () => {
  const prd = buildCloudFrontStack('prd-v032');
  prd.hasResourceProperties('AWS::WAFv2::WebACL', {
    Rules: Match.arrayWith([
      Match.objectLike({
        Name: 'prd-v032-decidim-MalformedFilterParams',
        Priority: 0,
        Statement: {
          ByteMatchStatement: {
            SearchString: '%5b%5d%5b%5b%5d',
            FieldToMatch: { QueryString: {} },
            TextTransformations: [{ Priority: 0, Type: 'LOWERCASE' }],
            PositionalConstraint: 'CONTAINS',
          },
        },
        Action: { Block: {} },
      }),
    ]),
  });
});

test('/system は正規化したパスで判定し、各環境の代表ホストでだけ許可する', () => {
  const staging = buildCloudFrontStack('staging');
  staging.hasResourceProperties('AWS::WAFv2::WebACL', {
    Rules: Match.arrayWith([
      Match.objectLike({
        Name: 'staging-decidim-AllowSystemLogin',
        Priority: 7,
        Statement: {
          AndStatement: {
            Statements: [
              hostIs('staging-decidim.diycities.jp'),
              normalizedSystemPath,
              { IPSetReferenceStatement: { Arn: Match.anyValue() } },
            ],
          },
        },
        Action: { Allow: {} },
      }),
      Match.objectLike({
        Name: 'staging-decidim-SystemLoginBlock',
        Priority: 8,
        Statement: normalizedSystemPath,
        Action: { Block: Match.anyValue() },
        VisibilityConfig: Match.objectLike({ MetricName: 'staging-decidim-SystemLoginBlock' }),
      }),
    ]),
  });

  const prd = buildCloudFrontStack('prd-v032');
  prd.hasResourceProperties('AWS::WAFv2::WebACL', {
    Rules: Match.arrayWith([
      Match.objectLike({
        Name: 'prd-v032-decidim-AllowSystemLogin',
        Priority: 7,
        Statement: {
          AndStatement: {
            Statements: [
              {
                OrStatement: {
                  Statements: [
                    hostIs('prd-v032-decidim.diycities.jp'),
                    hostIs('production.diycities.jp'),
                  ],
                },
              },
              normalizedSystemPath,
              { IPSetReferenceStatement: { Arn: Match.anyValue() } },
            ],
          },
        },
        Action: { Allow: {} },
      }),
      Match.objectLike({
        Name: 'prd-v032-decidim-SystemLoginBlock',
        Priority: 8,
        Statement: normalizedSystemPath,
      }),
    ]),
  });
});

test.each(['dev', 'staging', 'prd-v032'])('%s は /system の許可 IP を SSM から読む', (stage) => {
  const template = buildCloudFrontStack(stage);
  template.resourceCountIs('AWS::WAFv2::IPSet', 1);
  template.hasResourceProperties('AWS::WAFv2::IPSet', {
    Scope: 'CLOUDFRONT',
    IPAddressVersion: 'IPV4',
    Addresses: { Ref: Match.stringLikeRegexp('SsmParameterValue') },
  });
  template.hasParameter('*', {
    Type: 'AWS::SSM::Parameter::Value<List<String>>',
    Default: `/decidim-cfj/${stage}/SYSTEM_ALLOWED_IPV4`,
  });
});

test('Mailpit は dev・staging で許可 IP 以外を拒否する', () => {
  const staging = buildCloudFrontStack('staging');
  staging.hasResourceProperties('AWS::WAFv2::WebACL', {
    Rules: Match.arrayWith([
      Match.objectLike({
        Name: 'staging-decidim-MailpitBlock',
        Priority: 9,
        Statement: {
          AndStatement: {
            Statements: [
              Match.objectLike({
                ByteMatchStatement: Match.objectLike({
                  SearchString: '/mailpit',
                  PositionalConstraint: 'STARTS_WITH',
                }),
              }),
              {
                NotStatement: {
                  Statement: { IPSetReferenceStatement: { Arn: Match.anyValue() } },
                },
              },
            ],
          },
        },
        Action: { Block: Match.anyValue() },
      }),
    ]),
  });

  const prd = buildCloudFrontStack('prd-v032');
  prd.hasResourceProperties('AWS::WAFv2::WebACL', {
    Rules: Match.not(
      Match.arrayWith([Match.objectLike({ Name: 'prd-v032-decidim-MailpitBlock' })])
    ),
  });
});

test('本番以外は代表ホストを CloudFront の別名と DNS に加える', () => {
  const staging = buildCloudFrontStack('staging');
  staging.hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: Match.objectLike({
      Aliases: ['staging-decidim-alb-origin.diycities.jp', 'staging-decidim.diycities.jp'],
    }),
  });
  staging.hasResourceProperties('AWS::Route53::RecordSet', {
    Name: 'staging-decidim.diycities.jp.',
    Type: 'A',
  });

  const prd = buildCloudFrontStack('prd-v032');
  prd.hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: Match.objectLike({
      Aliases: ['prd-v032-decidim-alb-origin.diycities.jp', '*.diycities.jp'],
    }),
  });
  prd.resourceCountIs('AWS::Route53::RecordSet', 0);
});

function signUpCaptchaRule(template: Template) {
  const acl = Object.values(template.findResources('AWS::WAFv2::WebACL'))[0] as {
    Properties: { Rules: { Name: string }[] };
  };
  return acl.Properties.Rules.find((rule) => rule.Name.endsWith('-SignUpCaptcha')) as
    | {
        Priority: number;
        Action: Record<string, unknown>;
        CaptchaConfig: unknown;
        Statement: {
          OrStatement: {
            Statements: [
              { RegexMatchStatement: { RegexString: string } },
              {
                AndStatement: {
                  Statements: [
                    { ByteMatchStatement: { SearchString: string } },
                    { RegexMatchStatement: { RegexString: string } },
                  ];
                };
              },
            ];
          };
        };
      }
    | undefined;
}

test('新規登録の画面と送信は、設定に従って WAF の CAPTCHA を数える', () => {
  const rule = signUpCaptchaRule(buildCloudFrontStack('staging'));

  expect(rule?.Priority).toBe(10);
  expect(rule?.Action).toEqual({ Count: {} });
  expect(rule?.CaptchaConfig).toEqual({ ImmunityTimeProperty: { ImmunityTime: 1800 } });
});

test('captcha にすると、新規登録でパズルを出す', () => {
  const rule = signUpCaptchaRule(buildCloudFrontStack('staging', { signUpCaptcha: 'captcha' }));

  expect(rule?.Action).toEqual({ Captcha: {} });
});

test('設定が無ければ、新規登録のルールを作らない', () => {
  const rule = signUpCaptchaRule(buildCloudFrontStack('staging', { signUpCaptcha: undefined }));

  expect(rule).toBeUndefined();
});

test('新規登録のルールは、登録の画面と送信のパスだけに当たる', () => {
  const statements = signUpCaptchaRule(buildCloudFrontStack('staging'))!.Statement.OrStatement
    .Statements;
  const page = new RegExp(statements[0].RegexMatchStatement.RegexString);
  const [method, path] = statements[1].AndStatement.Statements;
  const submit = new RegExp(path.RegexMatchStatement.RegexString);

  expect(method.ByteMatchStatement.SearchString).toBe('POST');
  ['/ja/users/sign_up', '/en/users/sign_up/', '/zh-cn/users/sign_up'].forEach((p) =>
    expect(page.test(p)).toBe(true)
  );
  ['/ja/users/sign_in', '/users/sign_up', '/ja/users/sign_up/extra', '/ja/processes'].forEach((p) =>
    expect(page.test(p)).toBe(false)
  );
  ['/ja/users', '/en/users/'].forEach((p) => expect(submit.test(p)).toBe(true));
  [
    '/ja/users/sign_in',
    '/ja/users/password',
    '/ja/omniauth_registrations',
    '/ja/users/cancel',
  ].forEach((p) => expect(submit.test(p)).toBe(false));
});

test('Cloudfront Stack Created', () => {
  const app = new cdk.App();

  const stage = 'staging';
  const config: Config = getConfig(stage);
  const serviceName = `decidim`;

  const cloudfrontEnv = {
    account: config.aws.accountId,
    region: 'us-east-1',
  };

  const cloudfront = new CloudFrontStack(app, `${stage}${serviceName}CloudFrontStack`, {
    stage,
    serviceName,
    env: cloudfrontEnv,
    domain: config.domain,
    certificateArn: config.cloudfrontCertificate,
    s3BucketName: `${config.s3Bucket}-bucket`,
  });

  const template = Template.fromStack(cloudfront);

  // Assert the template matches the snapshot.
  expect(template.toJSON()).toMatchSnapshot();
});
