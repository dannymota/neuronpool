# Set Up Your Own NeuronPool on Cloudflare

Creates the settings for your own copy and, with `--deploy`, the database and storage too.

Run it from a copy of this repository.

```bash
npm run create-coordinator -- ./my-pool --account YOUR_ACCOUNT_ID --region enam --domain pool.example.com --deploy
```

Leave out `--deploy` to get the settings and a list of steps to do yourself. Run it with `--help` to see every option.
