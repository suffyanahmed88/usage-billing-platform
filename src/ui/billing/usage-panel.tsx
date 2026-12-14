import { formatMoney } from '@/domain/money/money';
import type { CurrentUsage } from '@/server/usage/current-usage';
import { formatDate, formatQuantity } from '../format';
import { DataTable } from '../table';

export function UsagePanel({ usage }: { usage: CurrentUsage }) {
  return (
    <>
      <dl className="facts">
        <div>
          <dt>Plan</dt>
          <dd>
            {usage.plan.planName} (version {usage.plan.version})
          </dd>
        </div>
        <div>
          <dt>Period (UTC)</dt>
          <dd>
            {formatDate(usage.periodStart)} to {formatDate(usage.periodEnd)}
          </dd>
        </div>
        {usage.endsAt && (
          <div>
            <dt>Cancelled, ends</dt>
            <dd>{formatDate(usage.endsAt)}</dd>
          </div>
        )}
      </dl>
      <DataTable label="Estimated charges for the current period">
        <thead>
          <tr>
            <th scope="col">Charge</th>
            <th scope="col" className="number">
              Quantity
            </th>
            <th scope="col" className="number">
              Amount so far
            </th>
          </tr>
        </thead>
        <tbody>
          {usage.segments.flatMap((segment) =>
            segment.lines.map((line) => (
              <tr key={`${segment.start.getTime()}-${line.priceId}`}>
                <th scope="row">
                  {line.description}
                  {usage.segments.length > 1 && (
                    <div className="muted small">
                      {segment.planName}, {formatDate(segment.start)} to {formatDate(segment.end)}
                    </div>
                  )}
                </th>
                <td className="number">
                  {line.quantity === null
                    ? ''
                    : `${formatQuantity(line.quantity)} ${line.unit ?? ''}`}
                </td>
                <td className="number">{formatMoney(line.amountMinor, usage.currency)}</td>
              </tr>
            )),
          )}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={2}>
              Estimated total
            </th>
            <td className="number">{formatMoney(usage.estimatedTotalMinor, usage.currency)}</td>
          </tr>
        </tfoot>
      </DataTable>
    </>
  );
}
