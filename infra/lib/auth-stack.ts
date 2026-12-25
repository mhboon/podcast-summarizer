import { createHash } from 'node:crypto';
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import type { Construct } from 'constructs';
import { MEMBERS_GROUP } from '../lambda/mcp/auth';

export interface AuthStackProps extends StackProps {
  /** The MCP server's domain. Without it only the pool exists; the sign-in page and MCP client need the domain. */
  mcpDomain?: string;
  /** What the sign-in address is derived from; default the MCP domain (see DomainConfig.authDomainSeed). */
  authDomainSeed?: string;
}

/**
 * Who may use the service. A dedicated Cognito pool (nothing shared with other apps in the account):
 * accounts are created by an admin, there is no self sign-up, and nothing is ever emailed.
 * Only members of the `Members` group get in; the MCP server checks that on every request.
 */
export class PodcastSummarizerAuthStack extends Stack {
  public readonly userPool: cognito.UserPool;
  /** Public app client for MCP clients (hosted sign-in page + PKCE). Only when a domain is configured. */
  public readonly mcpClient?: cognito.UserPoolClient;
  /** Cognito's sign-in page address. Only when a domain is configured. */
  public readonly authBaseUrl?: string;

  constructor(scope: Construct, id: string, props: AuthStackProps = {}) {
    super(scope, id, props);

    this.userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: 'podcast-summarizer-users',
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      accountRecovery: cognito.AccountRecovery.NONE,
      // Who may sign in is hard to rebuild: never delete the pool with the stack.
      removalPolicy: RemovalPolicy.RETAIN,
      deletionProtection: true,
    });
    new cognito.CfnUserPoolGroup(this, 'MembersGroup', {
      userPoolId: this.userPool.userPoolId,
      groupName: MEMBERS_GROUP,
      description: 'May use the Podcast Summarizer',
    });

    if (props.mcpDomain) {
      // Cognito's own sign-in page, on a prefix named after a hash of the (first) MCP domain: unique, and nothing personal in it.
      const prefix = `podcast-summarizer-${createHash('sha256').update(props.authDomainSeed ?? props.mcpDomain).digest('hex').slice(0, 8)}`;
      this.authBaseUrl = this.userPool.addDomain('AuthDomain', { cognitoDomain: { domainPrefix: prefix } }).baseUrl();
      // One return address: the MCP server's own /callback, which passes people on to the client they came from.
      this.mcpClient = this.userPool.addClient('McpClient', {
        generateSecret: false,
        oAuth: {
          flows: { authorizationCodeGrant: true },
          scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL],
          callbackUrls: [`https://${props.mcpDomain}/callback`],
        },
        supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
        accessTokenValidity: Duration.hours(1),
        idTokenValidity: Duration.hours(1),
        refreshTokenValidity: Duration.days(30),
        preventUserExistenceErrors: true,
      });
      // Left unset, Cognito also allows SRP and custom sign-in with this client id. It signs in through the
      // hosted page only; the one other flow it needs is refreshing a token.
      (this.mcpClient.node.defaultChild as cognito.CfnUserPoolClient).explicitAuthFlows = ['ALLOW_REFRESH_TOKEN_AUTH'];
      new CfnOutput(this, 'McpClientId', { value: this.mcpClient.userPoolClientId });
      new CfnOutput(this, 'AuthBaseUrl', { value: this.authBaseUrl });
    }
    new CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId });
  }
}
