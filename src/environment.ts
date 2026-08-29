export let serverUrl:URL;
export let serverUrlNoAuth:URL;

export const setEnvironment = (instanceUrl:string|undefined) => {
  if (!instanceUrl) {
    throw new Error('Missing instance URL');
  }

  // strip trailing slash from to prevent bugs in path matching
  const chtUrl = instanceUrl.replace(/\/$/, '');
  const parsedUrl = new URL(chtUrl);

  serverUrl = new URL('/', parsedUrl);
  serverUrlNoAuth = new URL('/', parsedUrl);
  serverUrlNoAuth.username = '';
  serverUrlNoAuth.password = '';
};

