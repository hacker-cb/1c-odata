/** The smallest `$metadata` a schema builds from: one namespace, an empty container. */
export const MINIMAL_EDMX =
  '<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx"><edmx:DataServices><Schema xmlns="http://schemas.microsoft.com/ado/2009/11/edm" Namespace="StandardODATA"><EntityContainer Name="EnterpriseV8" m:IsDefaultEntityContainer="true" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata"/></Schema></edmx:DataServices></edmx:Edmx>'

/** Whether a request a stubbed 1С received is the `$metadata` download, not the service-root probe. */
export function isMetadata(url: string | URL): boolean {
  return decodeURIComponent(String(url)).endsWith('/$metadata')
}

/**
 * What a stubbed 1С answers a request with: {@link MINIMAL_EDMX} at `$metadata`, an empty OData service
 * document anywhere else — the service root `verifyConnectivity` probes before it loads the schema (#386).
 */
export function oneCResponse(url: string | URL): Response {
  return isMetadata(url)
    ? new Response(MINIMAL_EDMX, { headers: { 'content-type': 'application/xml' } })
    : new Response('{"odata.metadata":"x/$metadata","value":[]}', { headers: { 'content-type': 'application/json' } })
}
