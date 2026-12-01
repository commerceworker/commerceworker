import { index, layout, type RouteConfig, route } from '@react-router/dev/routes';

export default [
  route('login', 'routes/login.tsx'),
  route('login/two-factor', 'routes/login-two-factor.tsx'),
  route('login/passkey', 'routes/login-passkey.ts'),
  // Single sign-on with the workspace's identity provider (lib/sso.server.ts).
  route('login/sso', 'routes/login-sso.ts'),
  route('login/sso/callback', 'routes/login-sso-callback.ts'),
  route('login/sso/link', 'routes/login-sso-link.tsx'),
  route('logout', 'routes/logout.tsx'),
  // A new deployment's first admin, from its one-time setup code (lib/setup.server.ts).
  route('setup', 'routes/setup.tsx'),
  // The consent page MCP clients send people to (lib/oauth.server.ts).
  route('oauth/authorize', 'routes/oauth-authorize.tsx'),
  // Where a person approves a sign-in from a terminal (the device grant, lib/oauth-device.server.ts).
  route('oauth/device', 'routes/oauth-device.tsx'),
  // A cart's files and its product search, for staff (lib/cart-files.server.ts). A cart's buyer
  // reaches theirs, and the cart page itself, on the storefront (apps/storefront).
  route('carts/:cartId/attachments', 'routes/cart-attachments.ts'),
  route('carts/:cartId/attachments/:attachmentId', 'routes/cart-attachment.ts'),
  route('carts/:cartId/products', 'routes/cart-products.ts'),
  layout('routes/shell.tsx', [
    // An error boundary inside the shell, so a refused or missing page keeps the app around it.
    layout('routes/in-app.tsx', [
      index('routes/dashboard.tsx'),
      route('orders', 'routes/orders.tsx'),
      route('orders/new', 'routes/order-new.tsx'),
      // Demo data only: one-click scenarios, some with a simulated failure.
      route('orders/scenarios', 'routes/order-scenarios.tsx'),
      route('orders/:orderId', 'routes/order.tsx'),
      route('carts', 'routes/carts.tsx'),
      route('carts/:cartId', 'routes/cart.tsx'),
      route('flows', 'routes/flows.tsx'),
      route('flows/:flowId', 'routes/flow-editor.tsx'),
      route('approvals', 'routes/approvals.tsx'),
      // Buyers' purchase orders: the list, and a draft's editor (lib/purchase-orders.server.ts).
      route('purchase-orders', 'routes/purchase-orders.tsx'),
      route('purchase-orders/:poId', 'routes/purchase-order.tsx'),
      // Negotiated quotes: the list, and a quote's editor (lib/quotes.server.ts).
      route('quotes', 'routes/quotes.tsx'),
      route('quotes/:quoteId', 'routes/quote.tsx'),
      // Operations: orders waiting on the outside world, what they wrote to it, and mail they
      // started from.
      route('events', 'routes/events.tsx'),
      route('records', 'routes/records.tsx'),
      route('intake', 'routes/intake.tsx'),
      // The back office, each list searched and paged in D1 (lib/commerce.server.ts).
      route('imports', 'routes/imports.tsx'),
      route('imports/:id/report', 'routes/import-report.ts'),
      route('inventory', 'routes/inventory.tsx'),
      route('pricing', 'routes/pricing.tsx'),
      route('sellers', 'routes/sellers.tsx'),
      route('customers', 'routes/customers.tsx'),
      // The product editor: what the last feed left, the assistant's drafts, staged edits, and
      // publishing them (lib/catalog-board.server.ts, docs/product-editor.md).
      route('catalog', 'routes/catalog.tsx'),
      // A customer and its tax exemption certificates (lib/customers.server.ts).
      route('customers/:customerId', 'routes/customer.tsx'),
      // Revenue, endings, payments and step timings over 7, 30 or 90 days (lib/metrics.server.ts).
      route('performance', 'routes/performance.tsx'),
      route('promotions', 'routes/promotions.tsx'),
      // Named price books, their entries, who they are assigned to and their lifecycle
      // (lib/price-books.server.ts).
      route('price-books', 'routes/price-books.tsx'),
      route('price-books/:bookId', 'routes/price-book.tsx'),
      route('team', 'routes/team.tsx'),
      route('audit', 'routes/audit.tsx'),
      // Installed plugins (admin). Their own pages are under /plugins/<id>/, forwarded by workers/app.ts.
      // Outbound webhook subscriptions and their deliveries (admin, lib/webhooks.server.ts).
      route('webhooks', 'routes/webhooks.tsx'),
      // Privacy requests: export or erase one person (admin, lib/privacy.server.ts).
      route('privacy', 'routes/privacy.tsx'),
      // Signing keys for outside systems that send events or start orders (admin,
      // lib/integrations.server.ts).
      route('integrations', 'routes/integrations.tsx'),
      route('plugins', 'routes/plugins.tsx'),
      // A plugin's page drawn by the app, from the view it answered with (workers/app.ts).
      route('plugins/:pluginId/*', 'routes/plugin-page.tsx'),
      route('content/accounts', 'routes/content-accounts.tsx'),
      route('content', 'routes/content-shell.tsx', [
        index('routes/content/dashboard.tsx'),
        route('entries', 'routes/content/content.tsx', { id: 'content-layout' }, [
          index('routes/content/content-types.tsx', { id: 'content' }),
          route('space-import', 'routes/content/content-import.tsx', {
            id: 'content-space-import',
          }),
          route(':typeId', 'routes/content/content-entries.tsx', { id: 'content-type' }),
          route(':typeId/new', 'routes/content/content-entry.tsx', { id: 'content-new' }),
          route(':typeId/import', 'routes/content/content-import.tsx', { id: 'content-import' }),
          route(':typeId/entry', 'routes/content/content-singleton.tsx', {
            id: 'content-singleton',
          }),
          route(':typeId/:entryId', 'routes/content/content-entry.tsx', { id: 'content-entry' }),
        ]),
        route('approvals', 'routes/content/approvals.tsx', { id: 'content-approvals' }),
        route('releases', 'routes/content/releases.tsx', { id: 'content-releases' }),
        route('workflows', 'routes/content/workflows.tsx', { id: 'content-workflows' }),
        route('workflows/:id', 'routes/content/workflow.tsx', { id: 'content-workflow' }),
        route('taxonomy', 'routes/content/taxonomy.tsx', { id: 'content-taxonomy' }),
        route('assets', 'routes/content/assets.tsx', { id: 'content-assets' }),
        route('settings/:section?', 'routes/content/settings.tsx', { id: 'content-settings' }),
      ]),
      route('account', 'routes/account.tsx'),
    ]),
  ]),
  // A privacy export's file, posted from the Privacy requests page.
  route('privacy/export', 'routes/privacy-export.ts'),
  // Resource routes the editor and order page post to.
  route('catalog/cards', 'routes/catalog-cards.ts'),
  route('orders/:orderId/records', 'routes/order-records.ts'),
  route('customers/:customerId/tax-certificates/:certificateId', 'routes/tax-certificate-file.ts'),
  route('account/passkeys', 'routes/account-passkeys.ts'),
  route('account/step-up', 'routes/account-step-up.ts'),
] satisfies RouteConfig;
