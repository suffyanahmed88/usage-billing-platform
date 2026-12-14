import { formatMoney } from '@/domain/money/money';
import type { InvoiceDetails } from '@/server/invoicing/invoice-queries';
import { formatDate } from '../format';
import { DataTable } from '../table';

export function CreditNoteTable({ invoice }: { invoice: InvoiceDetails }) {
  return (
    <DataTable label="List of credit notes">
      <thead>
        <tr>
          <th scope="col">Number</th>
          <th scope="col">Issued (UTC)</th>
          <th scope="col">Reason</th>
          <th scope="col" className="number">
            Amount
          </th>
        </tr>
      </thead>
      <tbody>
        {invoice.creditNotes.map((note) => (
          <tr key={note.id}>
            <th scope="row">{note.number}</th>
            <td>{formatDate(note.issuedAt)}</td>
            <td>{note.reason}</td>
            <td className="number">{formatMoney(note.totalMinor, invoice.currency)}</td>
          </tr>
        ))}
      </tbody>
    </DataTable>
  );
}
