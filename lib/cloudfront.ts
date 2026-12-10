import {
  aws_certificatemanager,
  aws_cloudfront as cloudfront,
  aws_cloudfront_origins,
  aws_route53,
  aws_route53_targets,
  aws_s3,
  aws_ssm as ssm,
  aws_wafv2,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { BaseStackProps } from './props';
import {
  AllowedMethods,
  CachePolicy,
  OriginRequestPolicy,
  ResponseHeadersPolicy,
  ViewerProtocolPolicy,
} from 'aws-cdk-lib/aws-cloudfront';
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from 'aws-cdk-lib/custom-resources';
import {
  isPrd,
  ORIGIN_VERIFY_HEADER,
  originVerifyParameterName,
  systemAllowedIpParameterName,
} from './config';

export interface CloudFrontProps extends BaseStackProps {
  certificateArn: string;
  domain: string;
  s3BucketName: string;
  signUpCaptcha?: 'count' | 'captcha';
  signUpCaptchaExemptCountries?: string[];
}

export class CloudFrontStack extends Stack {
  public readonly cloudfrontEndpoint: string;
  public readonly cloudfrontOacId: string;

  constructor(scope: Construct, id: string, props: CloudFrontProps) {
    super(scope, id, props);
    const endpoint = `${props.stage}-${props.serviceName}-alb-origin.${props.domain}`;
    // この環境の代表ホスト。/system はここでだけ許可する
    const stageHost = `${props.stage}-${props.serviceName}.${props.domain}`;
    // アカウント一括発行など時間のかかる管理画面の処理が既定の 30 秒で切れるため延長する。
    // 60 秒を超える値はオリジンレスポンスタイムアウトのクォータ緩和申請が必要。
    const albOrigin = new aws_cloudfront_origins.HttpOrigin(endpoint, {
      readTimeout: Duration.seconds(60),
      customHeaders: {
        [ORIGIN_VERIFY_HEADER]: ssm.StringParameter.valueForStringParameter(
          this,
          originVerifyParameterName(props.stage)
        ),
      },
    });
    albOrigin.bind(this, { originId: 'defaultEndPoint' });

    // CloudFrontでOACを作成
    const originAccessControl = new cloudfront.S3OriginAccessControl(
      this,
      `${props.stage}-${props.serviceName}-OriginAccessControl`,
      {
        description: `${props.stage}-${props.serviceName}-OriginAccessControl`,
      }
    );

    const s3Bucket = aws_s3.Bucket.fromBucketAttributes(
      this,
      `${props.stage}-${props.serviceName}-S3Bucket`,
      {
        bucketName: props.s3BucketName,
        bucketArn: `arn:aws:s3:::${props.s3BucketName}`,
        region: 'ap-northeast-1',
        bucketRegionalDomainName: `${props.s3BucketName}.s3.ap-northeast-1.amazonaws.com`,
      }
    );

    this.cloudfrontOacId = originAccessControl.originAccessControlId;

    // S3オリジンの追加
    const s3Origin = aws_cloudfront_origins.S3BucketOrigin.withOriginAccessControl(s3Bucket, {
      originAccessControl,
    });

    interface WAFRule {
      name: string;
      priority: number;
      statement: Record<string, unknown>;
      overrideAction?: { none: Record<string, never> };
      action?: Record<string, unknown>;
      captchaConfig?: Record<string, unknown>;
      visibilityConfig: {
        cloudWatchMetricsEnabled: boolean;
        sampledRequestsEnabled: boolean;
        metricName: string;
      };
    }

    const rules: WAFRule[] = [
      {
        name: `${props.stage}-${props.serviceName}-AWSManagedRulesCommonRuleSet`,
        priority: 1,
        statement: {
          managedRuleGroupStatement: {
            vendorName: 'AWS',
            name: 'AWSManagedRulesCommonRuleSet',
            // Decidimはリッチテキストエディタ（Quill）でHTMLボディを送信するため、
            // 以下のルールが正規リクエストを誤検知でブロックする
            excludedRules: [
              { name: 'CrossSiteScripting_BODY' }, // リッチテキストのHTML投稿が誤検知される
              { name: 'SizeRestrictions_BODY' }, // 大きなフォーム投稿（画像添付等）がブロックされる
              { name: 'GenericRFI_BODY' }, // リッチテキスト内のURL記述が誤検知される
            ],
          },
        },
        overrideAction: { none: {} },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          sampledRequestsEnabled: true,
          metricName: `${props.stage}-${props.serviceName}-AWSManagedRulesCommonRuleSet`,
        },
      },
      {
        name: `${props.stage}-${props.serviceName}-AWSManagedRulesKnownBadInputsRuleSet`,
        priority: 2,
        statement: {
          managedRuleGroupStatement: {
            vendorName: 'AWS',
            name: 'AWSManagedRulesKnownBadInputsRuleSet',
          },
        },
        overrideAction: { none: {} },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          sampledRequestsEnabled: true,
          metricName: `${props.stage}-${props.serviceName}-AWSManagedRulesKnownBadInputsRuleSet`,
        },
      },
      {
        name: `${props.stage}-${props.serviceName}-AWSManagedRulesAmazonIpReputationList`,
        priority: 3,
        statement: {
          managedRuleGroupStatement: {
            vendorName: 'AWS',
            name: 'AWSManagedRulesAmazonIpReputationList',
          },
        },
        overrideAction: { none: {} },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          sampledRequestsEnabled: true,
          metricName: `${props.stage}-${props.serviceName}-AWSManagedRulesAmazonIpReputationList`,
        },
      },
      {
        name: `${props.stage}-${props.serviceName}-AWSManagedRulesLinuxRuleSet`,
        priority: 4,
        statement: {
          managedRuleGroupStatement: {
            vendorName: 'AWS',
            name: 'AWSManagedRulesLinuxRuleSet',
          },
        },
        overrideAction: { none: {} },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          sampledRequestsEnabled: true,
          metricName: `${props.stage}-${props.serviceName}-AWSManagedRulesLinuxRuleSet`,
        },
      },
      {
        name: `${props.stage}-${props.serviceName}-AWSManagedRulesSQLiRuleSet`,
        priority: 5,
        statement: {
          managedRuleGroupStatement: {
            vendorName: 'AWS',
            name: 'AWSManagedRulesSQLiRuleSet',
            // リッチテキストのHTML投稿がSQLインジェクションとして誤検知される
            excludedRules: [{ name: 'SQLi_BODY' }],
          },
        },
        overrideAction: { none: {} },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          sampledRequestsEnabled: true,
          metricName: `${props.stage}-${props.serviceName}-AWSManagedRulesSQLiRuleSet`,
        },
      },
    ];

    // 絞り込みのパラメータを崩した URL（filter[...][][[]...）を辿り続けるクローラーを止める。
    // 画面の絞り込みフォームからはこの形の URL は作られない。括弧を URL エンコードしないで送るものもあるので、デコードしてから判定する
    rules.unshift({
      name: `${props.stage}-${props.serviceName}-MalformedFilterParams`,
      priority: 0,
      statement: {
        byteMatchStatement: {
          searchString: '[][[]',
          fieldToMatch: { queryString: {} },
          textTransformations: [{ priority: 0, type: 'URL_DECODE' }],
          positionalConstraint: 'CONTAINS',
        },
      },
      action: { block: {} },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        sampledRequestsEnabled: true,
        metricName: `${props.stage}-${props.serviceName}-MalformedFilterParams`,
      },
    });

    // パスは正規化してから判定する
    const pathTransformations = [
      { priority: 0, type: 'URL_DECODE' },
      { priority: 1, type: 'NORMALIZE_PATH' },
      { priority: 2, type: 'LOWERCASE' },
    ];
    const systemPathStatement = {
      orStatement: {
        statements: [
          {
            byteMatchStatement: {
              searchString: '/system',
              fieldToMatch: { uriPath: {} },
              textTransformations: pathTransformations,
              positionalConstraint: 'EXACTLY',
            },
          },
          {
            byteMatchStatement: {
              searchString: '/system/',
              fieldToMatch: { uriPath: {} },
              textTransformations: pathTransformations,
              positionalConstraint: 'STARTS_WITH',
            },
          },
        ],
      },
    };

    const systemHosts = [stageHost, ...(isPrd(props.stage) ? ['production.diycities.jp'] : [])];
    const hostStatements = systemHosts.map((host) => ({
      byteMatchStatement: {
        searchString: host,
        fieldToMatch: { singleHeader: { Name: 'host' } },
        textTransformations: [{ priority: 0, type: 'LOWERCASE' }],
        positionalConstraint: 'EXACTLY',
      },
    }));

    const allowedIpSet = new aws_wafv2.CfnIPSet(this, 'SystemAllowedIpSet', {
      name: `${props.stage}-${props.serviceName}-SystemAllowedIpSet`,
      scope: 'CLOUDFRONT',
      ipAddressVersion: 'IPV4',
      addresses: ssm.StringListParameter.valueForTypedListParameter(
        this,
        systemAllowedIpParameterName(props.stage)
      ),
    });

    rules.push({
      name: `${props.stage}-${props.serviceName}-AllowSystemLogin`,
      priority: 7,
      statement: {
        andStatement: {
          statements: [
            hostStatements.length > 1
              ? { orStatement: { statements: hostStatements } }
              : hostStatements[0],
            systemPathStatement,
            { ipSetReferenceStatement: { arn: allowedIpSet.attrArn } },
          ],
        },
      },
      action: {
        allow: {},
      },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        sampledRequestsEnabled: true,
        metricName: `${props.stage}-${props.serviceName}-AllowSystemLogin`,
      },
    });

    rules.push({
      name: `${props.stage}-${props.serviceName}-SystemLoginBlock`,
      priority: 8,
      statement: systemPathStatement,
      action: {
        block: {
          customResponse: {
            responseCode: 403,
            customResponseBodyKey: 'disable-action',
          },
        },
      },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        sampledRequestsEnabled: true,
        metricName: `${props.stage}-${props.serviceName}-SystemLoginBlock`,
      },
    });

    // Mailpit（dev・staging のみ）の受信箱も許可 IP からだけ通す
    if (!isPrd(props.stage)) {
      rules.push({
        name: `${props.stage}-${props.serviceName}-MailpitBlock`,
        priority: 9,
        statement: {
          andStatement: {
            statements: [
              {
                byteMatchStatement: {
                  searchString: '/mailpit',
                  fieldToMatch: { uriPath: {} },
                  textTransformations: pathTransformations,
                  positionalConstraint: 'STARTS_WITH',
                },
              },
              {
                notStatement: {
                  statement: { ipSetReferenceStatement: { arn: allowedIpSet.attrArn } },
                },
              },
            ],
          },
        },
        action: {
          block: {
            customResponse: {
              responseCode: 403,
              customResponseBodyKey: 'disable-action',
            },
          },
        },
        visibilityConfig: {
          cloudWatchMetricsEnabled: true,
          sampledRequestsEnabled: true,
          metricName: `${props.stage}-${props.serviceName}-MailpitBlock`,
        },
      });
    }

    // 新規登録の画面（GET /:locale/users/sign_up）と送信（POST /:locale/users）。拡張子付き（.html など）も同じ扱い。
    // パズルを解いた時刻から数えるので、画面は短く、送信は長くする。画面を通れば送信まで最低 110 分は通る。
    if (props.signUpCaptcha) {
      const localePrefix = '^/[a-z]{2,3}(-[a-z0-9]{2,4})?';
      const signUpAction = props.signUpCaptcha === 'captcha' ? { captcha: {} } : { count: {} };
      const signUpRules: {
        suffix: string;
        priority: number;
        immunityTime: number;
        statement: Record<string, unknown>;
      }[] = [
        {
          suffix: 'SignUpCaptchaPage',
          priority: 10,
          immunityTime: 600,
          statement: {
            regexMatchStatement: {
              regexString: `${localePrefix}/users/sign_up(\\.[a-z0-9]+)?/?$`,
              fieldToMatch: { uriPath: {} },
              textTransformations: pathTransformations,
            },
          },
        },
        {
          suffix: 'SignUpCaptchaSubmit',
          priority: 11,
          immunityTime: 7200,
          statement: {
            andStatement: {
              statements: [
                {
                  byteMatchStatement: {
                    searchString: 'POST',
                    fieldToMatch: { method: {} },
                    textTransformations: [{ priority: 0, type: 'NONE' }],
                    positionalConstraint: 'EXACTLY',
                  },
                },
                {
                  regexMatchStatement: {
                    regexString: `${localePrefix}/users(\\.[a-z0-9]+)?/?$`,
                    fieldToMatch: { uriPath: {} },
                    textTransformations: pathTransformations,
                  },
                },
              ],
            },
          },
        },
      ];
      const exemptCountries = props.signUpCaptchaExemptCountries ?? [];
      // 除外する国からのアクセスには当てない。WAF は AND の中に AND を直接置けないので、元が AND なら条件を足す
      const notExempt = {
        notStatement: { statement: { geoMatchStatement: { countryCodes: exemptCountries } } },
      };
      const scoped = (statement: Record<string, unknown>) => {
        if (!exemptCountries.length) return statement;
        const and = statement.andStatement as { statements: Record<string, unknown>[] } | undefined;
        return {
          andStatement: { statements: [...(and ? and.statements : [statement]), notExempt] },
        };
      };
      signUpRules.forEach(({ suffix, priority, immunityTime, statement }) =>
        rules.push({
          name: `${props.stage}-${props.serviceName}-${suffix}`,
          priority,
          statement: scoped(statement),
          action: signUpAction,
          captchaConfig: { immunityTimeProperty: { immunityTime } },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            sampledRequestsEnabled: true,
            metricName: `${props.stage}-${props.serviceName}-${suffix}`,
          },
        })
      );
    }

    const waf: aws_wafv2.CfnWebACL = new aws_wafv2.CfnWebACL(this, 'CfnWebACL', {
      name: `${props.stage}-${props.serviceName}-webAcl`,
      defaultAction: { allow: {} },
      scope: 'CLOUDFRONT',
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        sampledRequestsEnabled: true,
        metricName: `${props.stage}-${props.serviceName}-webAcl-metrics`,
      },
      description: `Web ACL for ${props.stage}-${props.serviceName}-cloudfront`,
      rules: rules,
      customResponseBodies: {
        'disable-action': {
          content: '<div>error: access denied</div>',
          contentType: 'TEXT_HTML',
        },
      },
    });

    // WAF Log（本番環境のみ）
    if (isPrd(props.stage)) {
      // autoDeleteObjects は付けない。付けると CDK が AWS::S3::BucketPolicy を生成するが、
      // 後続の WafLoggingConfig 作成時に AWS のログ配信サービスが AWSLogDeliveryWrite ポリシーを
      // 同一バケットへ自動付与するため「bucket policy already exists」で CREATE_FAILED となる。
      // WAF ログ用途はこの自動付与ポリシーのみで足りる。破棄時は手動で空にする運用とする。
      const wafLogBucket = new aws_s3.Bucket(this, `${props.stage}WafLogBucket`, {
        bucketName: `aws-waf-logs-${props.s3BucketName}`,
        blockPublicAccess: aws_s3.BlockPublicAccess.BLOCK_ALL,
        removalPolicy: RemovalPolicy.DESTROY,
        lifecycleRules: [{ expiration: Duration.days(180) }],
      });

      new aws_wafv2.CfnLoggingConfiguration(this, 'WafLoggingConfig', {
        resourceArn: waf.attrArn,
        logDestinationConfigs: [wafLogBucket.bucketArn],
      });
    }

    // 初回デプロイ時など、既存ディストリビューションとの CNAME 衝突（CNAMEAlreadyExists）を
    // 避けるため、`-c claimWildcard=false` でワイルドカード(*.domain)エイリアスの付与をスキップできる。
    // 既定は true。切替後に associate-alias でワイルドカードを移動したら、フラグ無し（true）で再デプロイして整合させる。
    const claimWildcard = this.node.tryGetContext('claimWildcard') !== 'false';
    // ワイルドカードを持つ本番では、代表ホストもワイルドカードの DNS と別名で届く
    const wildcardAlias = isPrd(props.stage) && claimWildcard;

    // dev/staging は検索エンジンにインデックスさせない
    const noIndexResponseHeadersPolicy = !isPrd(props.stage)
      ? new ResponseHeadersPolicy(this, 'NoIndexResponseHeadersPolicy', {
          customHeadersBehavior: {
            customHeaders: [{ header: 'X-Robots-Tag', value: 'noindex, nofollow', override: true }],
          },
        })
      : undefined;

    const stripS3PrefixFn = new cloudfront.Function(this, 'StripS3PrefixFn', {
      code: cloudfront.FunctionCode.fromInline(`
                function handler(event) {
                  var req = event.request;
                  req.headers['x-cf-uri-rewrite'] = { value: 'strip-s3-prefix' };
                  req.headers['x-cf-func'] = { value: 'strip-s3-prefix' };
                  if (!req || !req.uri) return req;
                  if (req.uri.startsWith('/s3/')) {
                    var rest = req.uri.substring(4); // "/s3/"
                    req.uri = ('/' + rest).replace(/\\/+/g, '/'); // // を 1本に
                  }
                  return req;
                }
                  `),
    });

    // CloudFront Log
    const logBucket = new aws_s3.Bucket(this, `${props.stage}AlbLogBucket`, {
      objectOwnership: aws_s3.ObjectOwnership.OBJECT_WRITER,
      blockPublicAccess: aws_s3.BlockPublicAccess.BLOCK_ALL,
      bucketName: `${props.s3BucketName}-cloudfront-logs`,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      lifecycleRules: [{ expiration: Duration.days(180) }],
    });

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      priceClass: isPrd(props.stage)
        ? cloudfront.PriceClass.PRICE_CLASS_ALL
        : cloudfront.PriceClass.PRICE_CLASS_200,
      defaultBehavior: {
        origin: albOrigin,
        allowedMethods: AllowedMethods.ALLOW_ALL,
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: CachePolicy.CACHING_DISABLED,
        // CloudFront-Viewer-Address などをアプリに渡す（利用者の IP でのアクセス制限やログに使う）
        originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_AND_CLOUDFRONT_2022,
        responseHeadersPolicy: noIndexResponseHeadersPolicy,
      },
      // Botによる無効URLへの連続アクセスがRailsまで到達するのを防ぐ。
      // 新規ページ追加時に一時的に404が返る可能性があるため、TTLは短く設定する。
      errorResponses: [
        {
          httpStatus: 404,
          ttl: Duration.seconds(60),
        },
      ],
      comment: `${props.stage}-${props.serviceName}-cloudfront`,
      domainNames: [endpoint, ...(wildcardAlias ? [`*.${props.domain}`] : [stageHost])],
      certificate: aws_certificatemanager.Certificate.fromCertificateArn(
        this,
        'cloudFrontCertificate',
        props.certificateArn
      ),
      webAclId: waf.attrArn,
      enableLogging: true,
      logBucket: logBucket,
      logFilePrefix: 'cloudfront-logs/',
    });

    // 存在しないファイルでも組織を特定して 404 を返せるように、Host を送る
    const packsOriginRequestPolicy = new cloudfront.OriginRequestPolicy(
      this,
      'PacksOriginRequestPolicy',
      {
        originRequestPolicyName: `${props.stage}-${props.serviceName}-packs`,
        headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList(
          'Host',
          'CloudFront-Viewer-Address'
        ),
        queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.none(),
        cookieBehavior: cloudfront.OriginRequestCookieBehavior.none(),
      }
    );

    distribution.addBehavior('decidim-packs/*', albOrigin, {
      allowedMethods: AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
      viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      cachePolicy: CachePolicy.CACHING_OPTIMIZED,
      originRequestPolicy: packsOriginRequestPolicy,
    });

    distribution.addBehavior('/s3/*', s3Origin, {
      allowedMethods: AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
      viewerProtocolPolicy: ViewerProtocolPolicy.HTTPS_ONLY,
      cachePolicy: CachePolicy.CACHING_OPTIMIZED,
      originRequestPolicy: OriginRequestPolicy.CORS_S3_ORIGIN,
      functionAssociations: [
        {
          function: stripS3PrefixFn,
          eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
        },
      ],
    });

    // CloudFrontディストリビューションのドメイン名を出力
    new CfnOutput(this, 'CloudFrontDomainName', {
      value: distribution.distributionDomainName,
      description: 'CloudFront Distribution Domain Name',
      exportName: `${props.stage}-${props.serviceName}-CloudFrontDomainName`,
    });

    this.cloudfrontEndpoint = distribution.distributionDomainName;

    if (!wildcardAlias) {
      new aws_route53.ARecord(this, 'StageHostRecord', {
        zone: aws_route53.HostedZone.fromLookup(this, 'Zone', { domainName: props.domain }),
        recordName: `${props.stage}-${props.serviceName}`,
        target: aws_route53.RecordTarget.fromAlias(
          new aws_route53_targets.CloudFrontTarget(distribution)
        ),
      });
    }

    // OAC IDを出力（S3バケットポリシー設定用）
    new CfnOutput(this, 'OriginAccessControlId', {
      value: originAccessControl.originAccessControlId,
      description: 'CloudFront Origin Access Control ID',
      exportName: `${props.stage}-${props.serviceName}-OAC-ID`,
    });

    const ssmRegion = 'ap-northeast-1';
    const prj = `/decidim-cfj/${props.stage}`;

    const putParam = (idSuffix: string, name: string, value: string) =>
      new AwsCustomResource(this, `Write${idSuffix}ToSsmApne1`, {
        onCreate: {
          service: 'SSM',
          action: 'putParameter',
          region: ssmRegion,
          parameters: { Name: name, Value: value, Type: 'String', Overwrite: true },
          physicalResourceId: PhysicalResourceId.of(`${name}-${distribution.distributionId}`),
        },
        onUpdate: {
          service: 'SSM',
          action: 'putParameter',
          region: ssmRegion,
          parameters: { Name: name, Value: value, Type: 'String', Overwrite: true },
          physicalResourceId: PhysicalResourceId.of(`${name}-${distribution.distributionId}`),
        },
        policy: AwsCustomResourcePolicy.fromSdkCalls({
          resources: AwsCustomResourcePolicy.ANY_RESOURCE,
        }),
      });

    putParam('CfId', `${prj}/CLOUDFRONT_DISTRIBUTION_ID`, distribution.distributionId);
    putParam(
      'CfArn',
      `${prj}/CLOUDFRONT_DISTRIBUTION_ARN`,
      `arn:aws:cloudfront::${this.account}:distribution/${distribution.distributionId}`
    );
  }
}
