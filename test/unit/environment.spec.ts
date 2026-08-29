/// <reference types="mocha" />
import { expect } from 'chai';
import * as environment from '../../src/environment';

describe('environment', () => {
  it('throws when the instance url is missing', () => {
    expect(() => environment.setEnvironment(undefined)).to.throw('Missing instance URL');
    expect(() => environment.setEnvironment('')).to.throw('Missing instance URL');
  });

  it('throws on an unparseable url', () => {
    expect(() => environment.setEnvironment('not a url')).to.throw();
  });

  it('exposes the server root with and without credentials', () => {
    environment.setEnvironment('https://admin:s3cret@cht.example.org:10443/medic/');
    expect(environment.serverUrl.toString()).to.equal('https://admin:s3cret@cht.example.org:10443/');
    expect(environment.serverUrlNoAuth.toString()).to.equal('https://cht.example.org:10443/');
  });

  it('normalises a url with or without a trailing slash to the same server root', () => {
    environment.setEnvironment('http://localhost:5984');
    const withoutSlash = environment.serverUrl.toString();
    environment.setEnvironment('http://localhost:5984/');
    expect(environment.serverUrl.toString()).to.equal(withoutSlash).and.to.equal('http://localhost:5984/');
  });

  it('can be re-configured', () => {
    environment.setEnvironment('http://a:1@one');
    environment.setEnvironment('http://b:2@two');
    expect(environment.serverUrl.host).to.equal('two');
    expect(environment.serverUrl.username).to.equal('b');
  });
});
