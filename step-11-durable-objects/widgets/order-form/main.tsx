import { useId, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import {
  Notice,
  WidgetShell,
  errorText,
  formatAmount,
  formatCell,
  isRecord,
  normalizeToolResult,
  safeAreaStyle,
  useWidget,
  type WidgetToolResult,
} from "../shared";

// The OrderForm widget is linked to create_order and open_order_form. When
// the user submits the form it calls create_order back through the host; the
// server still resolves the tenant from the signed-in token and re-checks the
// customer and products for that company.

type OrderLine = {
  product: string;
  quantity: number;
  unit_price: string;
  line_total: string;
};

type CreatedOrder = {
  order_id: string;
  ordered_at: string;
  customer: string;
  email: string;
  lines: OrderLine[];
  total: string;
};

type FormLine = {
  key: number;
  product: string;
  quantity: string;
};

function parseCreatedOrder(value: unknown): CreatedOrder | null {
  if (
    !isRecord(value) ||
    typeof value.order_id !== "string" ||
    !Array.isArray(value.lines)
  ) {
    return null;
  }
  const lines: OrderLine[] = [];
  for (const line of value.lines) {
    if (!isRecord(line)) return null;
    lines.push({
      product: formatCell(line.product),
      quantity:
        typeof line.quantity === "number" ? line.quantity : Number(line.quantity),
      unit_price: formatCell(line.unit_price),
      line_total: formatCell(line.line_total),
    });
  }
  return {
    order_id: value.order_id,
    ordered_at: formatCell(value.ordered_at),
    customer: formatCell(value.customer),
    email: formatCell(value.email),
    lines,
    total: formatCell(value.total),
  };
}

function isOpenFormResult(value: unknown): boolean {
  return isRecord(value) && value.ready === true;
}

function OrderForm() {
  const fieldId = useId();
  const nextKey = useRef(1);
  const lastInput = useRef<Record<string, unknown> | undefined>(undefined);

  const [customerEmail, setCustomerEmail] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [customerCity, setCustomerCity] = useState("");
  const [isNewCustomer, setIsNewCustomer] = useState(false);
  const [orderedAt, setOrderedAt] = useState("");
  const [lines, setLines] = useState<FormLine[]>([
    { key: 0, product: "", quantity: "1" },
  ]);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

  function resetForm() {
    setCustomerEmail("");
    setCustomerName("");
    setCustomerCity("");
    setIsNewCustomer(false);
    setOrderedAt("");
    setLines([{ key: nextKey.current++, product: "", quantity: "1" }]);
  }

  // When the model's create_order call fails (for example a mistyped product
  // name), fill the form with what it tried so the user can fix and resubmit.
  function prefillFrom(args: Record<string, unknown> | undefined) {
    if (!args) return;
    if (typeof args.customer_email === "string") {
      setCustomerEmail(args.customer_email);
    }
    if (typeof args.ordered_at === "string") {
      setOrderedAt(args.ordered_at);
    }
    if (!Array.isArray(args.items)) return;
    const next: FormLine[] = [];
    for (const item of args.items) {
      if (!isRecord(item)) continue;
      next.push({
        key: nextKey.current++,
        product: typeof item.product_name === "string" ? item.product_name : "",
        quantity:
          typeof item.quantity === "number" || typeof item.quantity === "string"
            ? String(item.quantity)
            : "1",
      });
    }
    if (next.length > 0) setLines(next);
  }

  function handleToolResult(result: WidgetToolResult) {
    // Consume the last tool input once, so a notification for a call the
    // form itself started (callServerTool) never overwrites what the user
    // has typed with older arguments.
    const input = lastInput.current;
    lastInput.current = undefined;

    if (result.isError) {
      setCreated(null);
      setFormError(errorText(result, "The order could not be created."));
      prefillFrom(input);
      return;
    }
    if (isOpenFormResult(result.structuredContent)) {
      setCreated(null);
      setFormError(null);
      resetForm();
      return;
    }
    const order = parseCreatedOrder(result.structuredContent);
    if (order) {
      setCreated(order);
      setFormError(null);
      return;
    }
    setCreated(null);
  }

  const { app, isConnected, error, hostContext } = useWidget(
    "Stockroom OrderForm",
    {
      onToolInput: (args) => {
        lastInput.current = args;
      },
      onToolResult: handleToolResult,
    },
  );

  function updateLine(
    key: number,
    patch: Partial<Pick<FormLine, "product" | "quantity">>,
  ) {
    setLines((current) =>
      current.map((line) => (line.key === key ? { ...line, ...patch } : line)),
    );
  }

  function addLine() {
    setLines((current) => [
      ...current,
      { key: nextKey.current++, product: "", quantity: "1" },
    ]);
  }

  function removeLine(key: number) {
    setLines((current) => {
      if (current.length <= 1) return current;
      return current.filter((line) => line.key !== key);
    });
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!app || submitting) return;

    setFormError(null);
    const email = customerEmail.trim();
    if (!email) {
      setFormError("Enter the customer's email address.");
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setFormError("Enter a valid customer email address, for example ali@example.com.");
      return;
    }

    const newCustomerName = customerName.trim();
    const newCustomerCity = customerCity.trim();
    if (isNewCustomer) {
      if (!newCustomerName) {
        setFormError("Enter the new customer's name, or untick \"New customer\".");
        return;
      }
      if (!newCustomerCity) {
        setFormError("Enter the new customer's city, or untick \"New customer\".");
        return;
      }
    }

    const items: Array<{ product_name: string; quantity: number }> = [];
    for (const line of lines) {
      const name = line.product.trim();
      const quantity = Number(line.quantity);
      if (!name) {
        setFormError("Enter a product name on every line, or remove the empty line.");
        return;
      }
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
        setFormError(`Enter a whole-number quantity between 1 and 100 for "${name}".`);
        return;
      }
      items.push({ product_name: name, quantity });
    }
    if (items.length === 0) {
      setFormError("Add at least one product.");
      return;
    }

    const args: Record<string, unknown> = { customer_email: email, items };
    const date = orderedAt.trim();
    if (date) args.ordered_at = date;

    setSubmitting(true);
    try {
      if (isNewCustomer) {
        // Registering first makes the order's customer lookup succeed. The
        // tool is idempotent, so an email that already exists is returned
        // without changing the customer and the order can still be saved.
        const registered = normalizeToolResult(
          await app.callServerTool({
            name: "register_customer",
            arguments: {
              name: newCustomerName,
              email,
              city: newCustomerCity,
            },
          }),
        );
        if (registered.isError) {
          setFormError(
            errorText(
              registered,
              "The customer could not be registered. Check the details and try again.",
            ),
          );
          return;
        }
      }

      // callServerTool goes widget -> host -> this MCP server's create_order,
      // which resolves the company from the signed-in token again.
      const result = normalizeToolResult(
        await app.callServerTool({ name: "create_order", arguments: args }),
      );
      if (result.isError) {
        setFormError(
          errorText(result, "The order could not be created. Check the form and try again."),
        );
        return;
      }
      const order = parseCreatedOrder(result.structuredContent);
      if (!order) {
        setFormError(
          "The server returned an unreadable result. Check list_orders before saving again.",
        );
        return;
      }
      setCreated(order);
      setFormError(null);
    } catch (caught) {
      setFormError(
        caught instanceof Error
          ? `Could not create the order: ${caught.message}`
          : "Could not create the order. Try again.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  function startAnother() {
    setCreated(null);
    setFormError(null);
    resetForm();
  }

  const style = safeAreaStyle(hostContext);

  if (error) {
    return (
      <WidgetShell title="New order" style={style}>
        <Notice kind="error">Could not connect to the chat host: {error.message}</Notice>
      </WidgetShell>
    );
  }

  if (created) {
    return (
      <WidgetShell
        title="Order created"
        subtitle={`Order ${created.order_id} for ${created.customer}`}
        style={style}
      >
        <Notice kind="success">
          Saved order {created.order_id} ({created.lines.length} line
          {created.lines.length === 1 ? "" : "s"}, total {formatAmount(created.total)}).
        </Notice>
        <dl className="details">
          <div>
            <dt>Customer</dt>
            <dd>{created.customer}</dd>
          </div>
          <div>
            <dt>Email</dt>
            <dd>{created.email}</dd>
          </div>
          <div>
            <dt>Order date</dt>
            <dd>{created.ordered_at}</dd>
          </div>
          <div>
            <dt>Order ID</dt>
            <dd>{created.order_id}</dd>
          </div>
        </dl>
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Order lines</caption>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className="num">
                  Quantity
                </th>
                <th scope="col" className="num">
                  Unit price
                </th>
                <th scope="col" className="num">
                  Line total
                </th>
              </tr>
            </thead>
            <tbody>
              {created.lines.map((line, index) => (
                <tr key={`${line.product}-${index}`}>
                  <td>{line.product}</td>
                  <td className="num">{formatCell(line.quantity)}</td>
                  <td className="num">{formatAmount(line.unit_price)}</td>
                  <td className="num">{formatAmount(line.line_total)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" colSpan={3} className="num">
                  Total
                </th>
                <td className="num">{formatAmount(created.total)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        <div className="actions">
          <button type="button" onClick={startAnother}>
            Record another order
          </button>
        </div>
      </WidgetShell>
    );
  }

  return (
    <WidgetShell
      title="New order"
      subtitle="Record an order for a customer in your company, or register a new one."
      style={style}
    >
      {formError ? <Notice kind="error">{formError}</Notice> : null}
      {!isConnected ? <Notice>Connecting to the chat host…</Notice> : null}

      <form className="order-form" onSubmit={onSubmit} noValidate>
        <div className="field">
          <label htmlFor={`${fieldId}-email`}>Customer email</label>
          <input
            id={`${fieldId}-email`}
            name="customer_email"
            type="email"
            inputMode="email"
            autoComplete="off"
            placeholder="customer@example.com"
            value={customerEmail}
            onChange={(event) => setCustomerEmail(event.target.value)}
            disabled={submitting}
            aria-describedby={`${fieldId}-email-hint`}
            required
          />
          <p className="hint" id={`${fieldId}-email-hint`}>
            Use an existing customer&apos;s email, or tick &ldquo;New customer&rdquo; below.
          </p>
        </div>

        <div className="new-customer">
          <label className="checkbox-row">
            <input
              type="checkbox"
              name="is_new_customer"
              checked={isNewCustomer}
              onChange={(event) => setIsNewCustomer(event.target.checked)}
              disabled={submitting}
              aria-controls={`${fieldId}-new-customer-fields`}
            />
            <span>New customer — register them while saving</span>
          </label>
          {isNewCustomer ? (
            <div className="new-customer-fields" id={`${fieldId}-new-customer-fields`}>
              <div className="field">
                <label htmlFor={`${fieldId}-customer-name`}>Customer name</label>
                <input
                  id={`${fieldId}-customer-name`}
                  name="customer_name"
                  type="text"
                  autoComplete="organization"
                  placeholder="e.g. Karachi Foods"
                  value={customerName}
                  onChange={(event) => setCustomerName(event.target.value)}
                  disabled={submitting}
                  maxLength={120}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor={`${fieldId}-customer-city`}>City</label>
                <input
                  id={`${fieldId}-customer-city`}
                  name="customer_city"
                  type="text"
                  autoComplete="address-level2"
                  placeholder="e.g. Karachi"
                  value={customerCity}
                  onChange={(event) => setCustomerCity(event.target.value)}
                  disabled={submitting}
                  maxLength={120}
                  required
                />
              </div>
              <p className="hint">
                If this email is already registered, the existing customer is kept unchanged.
              </p>
            </div>
          ) : null}
        </div>

        <div className="field">
          <label htmlFor={`${fieldId}-date`}>Order date (optional)</label>
          <input
            id={`${fieldId}-date`}
            name="ordered_at"
            type="date"
            value={orderedAt}
            onChange={(event) => setOrderedAt(event.target.value)}
            disabled={submitting}
            aria-describedby={`${fieldId}-date-hint`}
          />
          <p className="hint" id={`${fieldId}-date-hint`}>
            Leave blank to use today's date.
          </p>
        </div>

        <fieldset className="items">
          <legend>Products</legend>
          {lines.map((line, index) => (
            <div className="item-row" key={line.key}>
              <input
                aria-label={`Product ${index + 1}`}
                name="product_name"
                type="text"
                autoComplete="off"
                placeholder="Exact product name"
                value={line.product}
                onChange={(event) =>
                  updateLine(line.key, { product: event.target.value })
                }
                disabled={submitting}
              />
              <input
                aria-label={`Quantity for product ${index + 1}`}
                name="quantity"
                type="number"
                inputMode="numeric"
                min={1}
                max={100}
                step={1}
                value={line.quantity}
                onChange={(event) =>
                  updateLine(line.key, { quantity: event.target.value })
                }
                disabled={submitting}
              />
              <button
                type="button"
                className="ghost"
                aria-label={`Remove product ${index + 1}`}
                onClick={() => removeLine(line.key)}
                disabled={submitting || lines.length <= 1}
              >
                Remove
              </button>
            </div>
          ))}
          <div className="actions">
            <button
              type="button"
              onClick={addLine}
              disabled={submitting || lines.length >= 20}
            >
              Add product
            </button>
          </div>
        </fieldset>

        <div className="actions">
          <button
            type="submit"
            className="primary"
            disabled={submitting || !app || !isConnected}
          >
            {submitting ? "Saving order…" : "Save order"}
          </button>
        </div>
        <p className="hint">
          The order is saved only for the signed-in company. Product prices are copied
          from the catalog.
        </p>
      </form>
    </WidgetShell>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<OrderForm />);
