import logo from './logo.svg';
import './App.css';
import { useEffect, useState } from 'react';

function useJson(path, init) {
  const [value, setValue] = useState({});

  useEffect(() => {
    let live = true;
    fetch(path, init)
      .then((response) => response.json())
      .then((data) => {
        if (live) setValue(data);
      })
      .catch(() => {
        if (live) setValue({});
      });
    return () => {
      live = false;
    };
  }, [path]);

  return value;
}

export default function App() {
  const profile = useJson('/api/userinfo/1314-sd', {
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
  });
  const rank = useJson('/repos/jaywcjlove/github-rank');
  const mocker = useJson('/repos/jaywcjlove/webpack-api-mocker');

  return (
    <div className="App">
      <header className="App-header">
        <img src={logo} className="App-logo" alt="logo" />
        <p>
          Edit <code>src/App.js</code> and save to reload.
        </p>
        <a
          className="App-link"
          href="https://reactjs.org"
          target="_blank"
          rel="noopener noreferrer"
        >
          Learn React
        </a>
        <dl>
          <dt>id</dt>
          <dd>{profile.id}</dd>
          <dt>name</dt>
          <dd>{profile.username}</dd>
          <dt>age</dt>
          <dd>{profile.sex}</dd>
          <dt>stars github-rank</dt>
          <dd>{rank.stargazers_count}</dd>
          <dt>stars webpack-api-mocker</dt>
          <dd>{mocker.stargazers_count}</dd>
        </dl>
      </header>
    </div>
  );
}
