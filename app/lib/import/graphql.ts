/**
 * GraphQL documents for catalog import. GraphQL Admin API only, 2026-10.
 * Field names verified against the current schema; products -> variants and
 * products -> media are the only nested connections (bulk limit: 5 total).
 */

export const PRODUCTS_BULK_QUERY = `#graphql
  {
    products {
      edges {
        node {
          id
          title
          handle
          status
          description
          productType
          vendor
          tags
          updatedAt
          seo { title description }
          variants {
            edges {
              node {
                id
                title
                sku
              }
            }
          }
          media {
            edges {
              node {
                ... on MediaImage {
                  id
                  image { url width height alt }
                }
              }
            }
          }
        }
      }
    }
  }
`;

export const CURRENT_BULK_OPERATION = `#graphql
  {
    currentBulkOperation {
      id
      status
      objectCount
      url
      errorCode
    }
  }
`;

export const RUN_BULK_QUERY = `#graphql
  mutation RunBulkQuery($query: String!) {
    bulkOperationRunQuery(query: $query) {
      bulkOperation { id status }
      userErrors { field message }
    }
  }
`;

/** Single product fetch for webhook-driven sync (create/update). */
export const PRODUCT_BY_ID = `#graphql
  query ProductById($id: ID!) {
    product(id: $id) {
      id
      title
      handle
      status
      description
      productType
      vendor
      tags
      updatedAt
      seo { title description }
      variants(first: 100) {
        nodes { id title sku }
      }
      media(first: 25) {
        nodes {
          ... on MediaImage {
            id
            image { url width height alt }
          }
        }
      }
    }
  }
`;

/** Structural type for the admin GraphQL client (authenticated per shop). */
export type AdminLike = {
  graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response>;
};

/** Minimal admin GraphQL call with error surfacing. */
export async function gql(
  admin: { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> },
  query: string,
  variables?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await admin.graphql(query, variables ? { variables } : undefined);
  const body = (await response.json()) as { data?: Record<string, unknown>; errors?: Array<{ message: string }> };
  if (!response.ok || body.errors?.length) {
    const messages = body.errors?.map((e) => e.message).join("; ") ?? `HTTP ${response.status}`;
    throw new Error(`GraphQL request failed: ${messages}`);
  }
  return body.data ?? {};
}
