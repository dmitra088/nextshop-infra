// Swagger UI's configuration for http://localhost:3000/api/docs (dev/api-docs/index.html loads it).
// One definition per service, each served by the service itself through the gateway. Link straight to one with
// /api/docs/?urls.primaryName=order-service (the menu at the top right updates the address bar the same way).
/* global SwaggerUIBundle, SwaggerUIStandalonePreset */
window.ui = SwaggerUIBundle({
  urls: [
    { name: "catalog-service", url: "/api/catalog/openapi.json" },
    { name: "order-service", url: "/api/orders/openapi.json" },
    { name: "auth-service", url: "/api/auth/openapi.json" },
  ],
  "urls.primaryName": "catalog-service",
  dom_id: "#swagger-ui",
  deepLinking: true,
  presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
  plugins: [SwaggerUIBundle.plugins.DownloadUrl],
  layout: "StandaloneLayout",
  displayRequestDuration: true,
  filter: true,
  // Never send the documents to validator.swagger.io for its badge.
  validatorUrl: null,
});
