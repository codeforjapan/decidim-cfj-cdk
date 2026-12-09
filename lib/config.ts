import { InstanceType } from 'aws-cdk-lib/aws-ec2';

export interface SubnetConfig {
  subnetId: string;
  availabilityZone: string;
  routeTableId: string;
}

export interface VpcConfig {
  vpcId: string;
  cidrBlock: string;
  availabilityZones: string[];
  publicSubnets: SubnetConfig[];
  privateSubnets: SubnetConfig[];
}

export interface RdsConfig {
  snapshot: boolean;
  snapshotIdentifier: string;
  instanceType: InstanceType;
  deletionProtection: boolean;
  allocatedStorage: number;
  maxAllocatedStorage: number;
  multiAz: boolean;
  enablePerformanceInsights: boolean;
}

/**
 * ECSタスクのリソース設定
 */
export interface EcsTaskResourceConfig {
  /**
   * CPU割り当て（CPU単位）
   * - 1024単位 = 1 vCPU
   * - 有効な値: 256, 512, 1024, 2048, 4096, 8192, 16384
   * - オプショナル: 指定しない場合はデフォルト値を使用
   */
  cpu?: number;

  /**
   * メモリ割り当て（MiB）
   * - CPUとメモリの組み合わせはAWS Fargateの制限に従う必要がある
   * - オプショナル: 指定しない場合はデフォルト値を使用
   */
  memory?: number;
}

export interface EcsConfig {
  smtpDomain: string;
  repository: string;
  certificates: string[];
  fargateCapacityProvider: capacityProviderStrategy;
  fargateSpotCapacityProvider: capacityProviderStrategy;

  /**
   * メインDecidimアプリケーションタスクのリソース設定
   * - オプショナル: 指定しない場合はデフォルト値（CPU: 2048, memory: 4096）を使用
   */
  mainApp?: EcsTaskResourceConfig;

  /**
   * Sidekiqワーカータスクのリソース設定
   * - オプショナル: 指定しない場合はデフォルト値（CPU: 512, memory: 2048）を使用
   */
  sidekiq?: EcsTaskResourceConfig;

  /**
   * スケジュールされたメンテナンスタスクのリソース設定
   * - 注意: 現在の実装ではメインアプリのタスク定義を使用
   * - このフィールドは将来の独立した設定のために予約されている
   * - オプショナル: 現在は使用されない
   */
  scheduledTasks?: EcsTaskResourceConfig;
}

export interface capacityProviderStrategy {
  base?: number;
  weight: number;
}

export interface Config {
  stage: string;

  vpc?: VpcConfig;
  aws: {
    accountId: string;
    region: string;
  };

  s3Bucket: string;

  // rds
  rds: RdsConfig;

  // elastiCache
  cacheNodeType: string;
  // engineVersion はエンジンごとの版（redis は "6.x"、valkey は "8.2" など）
  cacheEngine: 'redis' | 'valkey';
  engineVersion: string;
  numCacheNodes: number;
  automaticFailoverEnabled: boolean;

  ecs: EcsConfig;

  // service
  domain: string;
  cloudfrontCertificate: string;

  // true にすると、ALB は CloudFront のカスタムヘッダを持たないリクエストを 403 で拒否する。
  // ALB スタックは CloudFront スタックより先にデプロイされるため、まず false で
  // CloudFront にヘッダを付けてから true にする。CDK 管理外の配信も先にヘッダが必要。
  enforceOriginVerify: boolean;

  // CDK 管理外の CloudFront（makeour.city、inochi-forum.org など）のうち、バケットを OAC で読ませるもの。
  // バケットポリシーは CDK が丸ごと管理するので、手で足した許可はデプロイで消える。
  extraCloudFrontDistributionArns?: string[];

  // 新規登録の画面と送信に WAF の CAPTCHA をかける。count は数えるだけ、captcha でパズルを出す。
  // 書かなければルールを作らない。
  signUpCaptcha?: 'count' | 'captcha';

  // 新規登録の CAPTCHA をかけない国（ISO 3166-1 alpha-2。例：["JP"]）。アクセス元の IP で判定する。
  signUpCaptchaExemptCountries?: string[];
}

export const ORIGIN_VERIFY_HEADER = 'X-Origin-Verify';

// ap-northeast-1 と us-east-1 の両方に同じ値で置く。ALB の照合は大文字小文字を区別せず
// `*` `?` をワイルドカードとして扱うため、値は 16 進文字列にする。
export function originVerifyParameterName(stage: string): string {
  return `/decidim-cfj/${stage}/ORIGIN_VERIFY_SECRET`;
}

// /system と /mailpit を通す IP。コードに置かず us-east-1 の SSM（StringList、CIDR 表記）に置き、先に作っておく。
export function systemAllowedIpParameterName(stage: string): string {
  return `/decidim-cfj/${stage}/SYSTEM_ALLOWED_IPV4`;
}

export function getConfig(stage: string): Config {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(`../config/${stage}.json`) as Config;
}

// 本番ステージ一覧。ブルーグリーン移行中など本番が一時的に複数になる場合はここに併記する。
const PRD_STAGES: readonly string[] = ['prd-v032'];

// 本番ステージ判定。バージョニング/削除保護/監視アラーム等、本番のみ有効化する分岐で使う。
export function isPrd(stage: string): boolean {
  return PRD_STAGES.includes(stage);
}
