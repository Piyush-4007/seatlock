import { Duration } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** Encrypted, TLS-only queue with a DLQ and an alarm on anything in the DLQ. */
export function queueWithDlq(
  scope: Construct,
  id: string,
  name: string,
  visibility = Duration.seconds(60),
  maxReceiveCount = 5,
) {
  const dlq = new sqs.Queue(scope, `${id}Dlq`, {
    queueName: `${name}-dlq`,
    encryption: sqs.QueueEncryption.SQS_MANAGED,
    enforceSSL: true,
    retentionPeriod: Duration.days(14),
  });
  const queue = new sqs.Queue(scope, id, {
    queueName: name,
    encryption: sqs.QueueEncryption.SQS_MANAGED,
    enforceSSL: true,
    visibilityTimeout: visibility,
    deadLetterQueue: { queue: dlq, maxReceiveCount },
  });
  new cloudwatch.Alarm(scope, `${id}DlqAlarm`, {
    alarmName: `${name}-dlq-not-empty`,
    alarmDescription: `Messages in ${name}-dlq need a look (failed ${maxReceiveCount} times).`,
    metric: dlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5) }),
    threshold: 0,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
    evaluationPeriods: 1,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });
  return { queue, dlq };
}
