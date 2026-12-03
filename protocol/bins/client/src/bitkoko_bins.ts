/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/bitkoko_bins.json`.
 */
export type BitkokoBins = {
  "address": "FE3CNRov5qb3CjRWmAASJgRbaxdVUhd6a2XY8ZK2hoVN",
  "metadata": {
    "name": "bitkokoBins",
    "version": "0.4.0",
    "spec": "0.1.0",
    "description": "Bitkoko Bins Protocol: retire unwanted NFTs and tokens for redemption tokens; redeem a vaulted Bin"
  },
  "instructions": [
    {
      "name": "activateBin",
      "docs": [
        "§3. Vaults the Bin and opens its campaign, in one transaction. `recovery` receives the Bin",
        "if no token is ever outstanding again (§4.5, §4.9)."
      ],
      "discriminator": [
        24,
        244,
        84,
        121,
        80,
        195,
        87,
        231
      ],
      "accounts": [
        {
          "name": "admin",
          "writable": true,
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "asset",
          "writable": true
        },
        {
          "name": "bin",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "asset"
              }
            ]
          }
        },
        {
          "name": "campaign",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  97,
                  109,
                  112,
                  97,
                  105,
                  103,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin"
              }
            ]
          }
        },
        {
          "name": "rewardMint",
          "relations": [
            "config"
          ]
        },
        {
          "name": "reserve",
          "pda": {
            "seeds": [
              {
                "kind": "account",
                "path": "campaign"
              },
              {
                "kind": "const",
                "value": [
                  6,
                  221,
                  246,
                  225,
                  215,
                  101,
                  161,
                  147,
                  217,
                  203,
                  225,
                  70,
                  206,
                  235,
                  121,
                  172,
                  28,
                  180,
                  133,
                  237,
                  95,
                  91,
                  55,
                  145,
                  58,
                  140,
                  245,
                  133,
                  126,
                  255,
                  0,
                  169
                ]
              },
              {
                "kind": "account",
                "path": "rewardMint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89
              ]
            }
          }
        },
        {
          "name": "mplCoreProgram",
          "address": "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        },
        {
          "name": "binCollection",
          "docs": [
            "bare asset."
          ],
          "optional": true
        }
      ],
      "args": [
        {
          "name": "cost",
          "type": "u64"
        },
        {
          "name": "termsHash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "closeAfter",
          "type": "i64"
        },
        {
          "name": "recovery",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "closeCampaign",
      "docs": [
        "§4.5. Burns the reserve and fixes the Bin's cost at the supply left (D1); with none left,",
        "sends the Bin to its recovery recipient."
      ],
      "discriminator": [
        65,
        49,
        110,
        7,
        63,
        238,
        206,
        77
      ],
      "accounts": [
        {
          "name": "caller",
          "docs": [
            "The admin at any time; anyone once `close_after` has passed. Pays rent changes on a return."
          ],
          "writable": true,
          "signer": true
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "bin",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin.asset",
                "account": "bin"
              }
            ]
          }
        },
        {
          "name": "campaign",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  97,
                  109,
                  112,
                  97,
                  105,
                  103,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin"
              }
            ]
          }
        },
        {
          "name": "rewardMint",
          "writable": true,
          "relations": [
            "campaign"
          ]
        },
        {
          "name": "reserve",
          "writable": true,
          "relations": [
            "campaign"
          ]
        },
        {
          "name": "binAsset",
          "writable": true
        },
        {
          "name": "recovery"
        },
        {
          "name": "mplCoreProgram",
          "address": "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d"
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        },
        {
          "name": "binCollection",
          "docs": [
            "bare asset."
          ],
          "optional": true
        }
      ],
      "args": []
    },
    {
      "name": "createPermit",
      "docs": [
        "§4.3. Allowlists one source asset for one owner at a fixed reward."
      ],
      "discriminator": [
        115,
        112,
        27,
        231,
        45,
        228,
        206,
        52
      ],
      "accounts": [
        {
          "name": "admin",
          "writable": true,
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "bin",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin.asset",
                "account": "bin"
              }
            ]
          }
        },
        {
          "name": "campaign",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  97,
                  109,
                  112,
                  97,
                  105,
                  103,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin"
              }
            ]
          }
        },
        {
          "name": "sourceAsset"
        },
        {
          "name": "permit",
          "docs": [
            "Revision 0. It exists once per source and campaign: later terms go in `replace_permit`."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  114,
                  109,
                  105,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "campaign"
              },
              {
                "kind": "account",
                "path": "sourceAsset"
              },
              {
                "kind": "const",
                "value": [
                  0,
                  0,
                  0,
                  0
                ]
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "owner",
          "type": "pubkey"
        },
        {
          "name": "reward",
          "type": "u64"
        },
        {
          "name": "deadline",
          "type": "i64"
        },
        {
          "name": "termsHash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "createTokenPermit",
      "docs": [
        "§4.8. Allowlists one owner to retire an exact amount of one SPL token at a fixed reward."
      ],
      "discriminator": [
        80,
        68,
        96,
        95,
        221,
        181,
        84,
        6
      ],
      "accounts": [
        {
          "name": "admin",
          "writable": true,
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "bin",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin.asset",
                "account": "bin"
              }
            ]
          }
        },
        {
          "name": "campaign",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  97,
                  109,
                  112,
                  97,
                  105,
                  103,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin"
              }
            ]
          }
        },
        {
          "name": "mint",
          "docs": [
            "A legacy SPL Token mint (Token-2022 is not accepted), other than the reward mint and not a",
            "Token Metadata NFT's mint."
          ]
        },
        {
          "name": "permit",
          "docs": [
            "Revision 0: one chain of permits per owner and mint per campaign."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  116,
                  111,
                  107,
                  101,
                  110,
                  45,
                  112,
                  101,
                  114,
                  109,
                  105,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "campaign"
              },
              {
                "kind": "account",
                "path": "mint"
              },
              {
                "kind": "arg",
                "path": "owner"
              },
              {
                "kind": "const",
                "value": [
                  0,
                  0,
                  0,
                  0
                ]
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "owner",
          "type": "pubkey"
        },
        {
          "name": "amount",
          "type": "u64"
        },
        {
          "name": "reward",
          "type": "u64"
        },
        {
          "name": "deadline",
          "type": "i64"
        },
        {
          "name": "termsHash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "initConfig",
      "docs": [
        "§4.2. Once per deployment, signed by the program's upgrade authority, which names the admin."
      ],
      "discriminator": [
        23,
        235,
        115,
        232,
        168,
        96,
        1,
        231
      ],
      "accounts": [
        {
          "name": "authority",
          "docs": [
            "The upgrade authority recorded in `program_data`. Pays for the config."
          ],
          "writable": true,
          "signer": true
        },
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "rewardMint"
        },
        {
          "name": "program",
          "address": "FE3CNRov5qb3CjRWmAASJgRbaxdVUhd6a2XY8ZK2hoVN"
        },
        {
          "name": "programData"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "admin",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "redeemBin",
      "docs": [
        "§4.6. Burns every outstanding token, at most `max_tokens_to_burn`, and delivers the Bin",
        "atomically."
      ],
      "discriminator": [
        52,
        155,
        223,
        113,
        166,
        253,
        159,
        54
      ],
      "accounts": [
        {
          "name": "redeemer",
          "writable": true,
          "signer": true
        },
        {
          "name": "recipient"
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "bin",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin.asset",
                "account": "bin"
              }
            ]
          }
        },
        {
          "name": "campaign",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  97,
                  109,
                  112,
                  97,
                  105,
                  103,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin"
              }
            ]
          }
        },
        {
          "name": "rewardMint",
          "writable": true,
          "relations": [
            "campaign"
          ]
        },
        {
          "name": "reserve",
          "docs": [
            "Read only: tokens in the reserve are not outstanding. Nobody can move them out (§4.6)."
          ],
          "relations": [
            "campaign"
          ]
        },
        {
          "name": "redeemerToken",
          "writable": true
        },
        {
          "name": "binAsset",
          "writable": true
        },
        {
          "name": "redemption",
          "docs": [
            "Its address is unique per Bin, so a second redemption cannot create it."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  100,
                  101,
                  109,
                  112,
                  116,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin"
              }
            ]
          }
        },
        {
          "name": "mplCoreProgram",
          "address": "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d"
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        },
        {
          "name": "binCollection",
          "docs": [
            "bare asset."
          ],
          "optional": true
        }
      ],
      "args": [
        {
          "name": "maxTokensToBurn",
          "type": "u64"
        }
      ]
    },
    {
      "name": "replacePermit",
      "docs": [
        "§4.3. Revokes an unused permit and issues its next revision with new terms."
      ],
      "discriminator": [
        112,
        114,
        112,
        58,
        202,
        250,
        24,
        95
      ],
      "accounts": [
        {
          "name": "admin",
          "writable": true,
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "bin",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin.asset",
                "account": "bin"
              }
            ]
          }
        },
        {
          "name": "campaign",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  97,
                  109,
                  112,
                  97,
                  105,
                  103,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin"
              }
            ]
          }
        },
        {
          "name": "sourceAsset"
        },
        {
          "name": "oldPermit",
          "docs": [
            "The latest revision: the next one's address must still be free. It may already be revoked."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  114,
                  109,
                  105,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "campaign"
              },
              {
                "kind": "account",
                "path": "sourceAsset"
              },
              {
                "kind": "account",
                "path": "old_permit.revision",
                "account": "permit"
              }
            ]
          }
        },
        {
          "name": "permit",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  114,
                  109,
                  105,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "campaign"
              },
              {
                "kind": "account",
                "path": "sourceAsset"
              },
              {
                "kind": "account",
                "path": "old_permit.revision.wrapping_add(1)",
                "account": "permit"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "owner",
          "type": "pubkey"
        },
        {
          "name": "reward",
          "type": "u64"
        },
        {
          "name": "deadline",
          "type": "i64"
        },
        {
          "name": "termsHash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "replaceTokenPermit",
      "docs": [
        "§4.8. Revokes an unused token permit and issues its next revision with new terms."
      ],
      "discriminator": [
        224,
        71,
        215,
        34,
        243,
        242,
        215,
        214
      ],
      "accounts": [
        {
          "name": "admin",
          "writable": true,
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "bin",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin.asset",
                "account": "bin"
              }
            ]
          }
        },
        {
          "name": "campaign",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  97,
                  109,
                  112,
                  97,
                  105,
                  103,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin"
              }
            ]
          }
        },
        {
          "name": "mint",
          "docs": [
            "Checked again, as at creation: it may have become an NFT's mint since."
          ]
        },
        {
          "name": "oldPermit",
          "docs": [
            "The latest revision for this owner and mint. It may already be revoked."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  116,
                  111,
                  107,
                  101,
                  110,
                  45,
                  112,
                  101,
                  114,
                  109,
                  105,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "campaign"
              },
              {
                "kind": "account",
                "path": "mint"
              },
              {
                "kind": "account",
                "path": "old_permit.owner",
                "account": "tokenPermit"
              },
              {
                "kind": "account",
                "path": "old_permit.revision",
                "account": "tokenPermit"
              }
            ]
          }
        },
        {
          "name": "permit",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  116,
                  111,
                  107,
                  101,
                  110,
                  45,
                  112,
                  101,
                  114,
                  109,
                  105,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "campaign"
              },
              {
                "kind": "account",
                "path": "mint"
              },
              {
                "kind": "account",
                "path": "old_permit.owner",
                "account": "tokenPermit"
              },
              {
                "kind": "account",
                "path": "old_permit.revision.wrapping_add(1)",
                "account": "tokenPermit"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        },
        {
          "name": "reward",
          "type": "u64"
        },
        {
          "name": "deadline",
          "type": "i64"
        },
        {
          "name": "termsHash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "retireAndReward",
      "docs": [
        "§4.4. Burns the source asset, pays the reward and writes the receipt atomically."
      ],
      "discriminator": [
        103,
        218,
        92,
        155,
        120,
        115,
        40,
        83
      ],
      "accounts": [
        {
          "name": "owner",
          "writable": true,
          "signer": true,
          "relations": [
            "permit"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "bin",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin.asset",
                "account": "bin"
              }
            ]
          }
        },
        {
          "name": "campaign",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  97,
                  109,
                  112,
                  97,
                  105,
                  103,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin"
              }
            ]
          }
        },
        {
          "name": "permit",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  114,
                  109,
                  105,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "campaign"
              },
              {
                "kind": "account",
                "path": "sourceAsset"
              },
              {
                "kind": "account",
                "path": "permit.revision",
                "account": "permit"
              }
            ]
          }
        },
        {
          "name": "sourceAsset",
          "writable": true
        },
        {
          "name": "receipt",
          "docs": [
            "Its address is unique per source asset, so a second intake of the same asset cannot create it."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "sourceAsset"
              }
            ]
          }
        },
        {
          "name": "rewardMint",
          "relations": [
            "campaign"
          ]
        },
        {
          "name": "reserve",
          "writable": true,
          "relations": [
            "campaign"
          ]
        },
        {
          "name": "ownerToken",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "account",
                "path": "owner"
              },
              {
                "kind": "const",
                "value": [
                  6,
                  221,
                  246,
                  225,
                  215,
                  101,
                  161,
                  147,
                  217,
                  203,
                  225,
                  70,
                  206,
                  235,
                  121,
                  172,
                  28,
                  180,
                  133,
                  237,
                  95,
                  91,
                  55,
                  145,
                  58,
                  140,
                  245,
                  133,
                  126,
                  255,
                  0,
                  169
                ]
              },
              {
                "kind": "account",
                "path": "rewardMint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89
              ]
            }
          }
        },
        {
          "name": "mplCoreProgram",
          "address": "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d"
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "associatedTokenProgram",
          "address": "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "retireMetadataNftAndReward",
      "docs": [
        "§4.7. Burns a Token Metadata NFT or pNFT, pays the reward and writes the receipt atomically."
      ],
      "discriminator": [
        186,
        74,
        65,
        128,
        145,
        252,
        102,
        106
      ],
      "accounts": [
        {
          "name": "owner",
          "writable": true,
          "signer": true,
          "relations": [
            "permit"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "bin",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin.asset",
                "account": "bin"
              }
            ]
          }
        },
        {
          "name": "campaign",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  97,
                  109,
                  112,
                  97,
                  105,
                  103,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin"
              }
            ]
          }
        },
        {
          "name": "permit",
          "docs": [
            "The permit for this NFT: its source is the NFT's mint."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  114,
                  109,
                  105,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "campaign"
              },
              {
                "kind": "account",
                "path": "nftMint"
              },
              {
                "kind": "account",
                "path": "permit.revision",
                "account": "permit"
              }
            ]
          }
        },
        {
          "name": "nftMint",
          "writable": true
        },
        {
          "name": "nftToken",
          "docs": [
            "The owner's token account holding the NFT. Token Metadata closes it."
          ],
          "writable": true
        },
        {
          "name": "metadata",
          "writable": true
        },
        {
          "name": "edition",
          "writable": true
        },
        {
          "name": "tokenRecord",
          "writable": true,
          "optional": true
        },
        {
          "name": "collectionMetadata",
          "docs": [
            "NFT's metadata and decrements a sized collection."
          ],
          "writable": true,
          "optional": true
        },
        {
          "name": "receipt",
          "docs": [
            "Same address rule as a Core receipt: unique per source, so a second intake cannot create it."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "nftMint"
              }
            ]
          }
        },
        {
          "name": "rewardMint",
          "relations": [
            "campaign"
          ]
        },
        {
          "name": "reserve",
          "writable": true,
          "relations": [
            "campaign"
          ]
        },
        {
          "name": "ownerToken",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "account",
                "path": "owner"
              },
              {
                "kind": "const",
                "value": [
                  6,
                  221,
                  246,
                  225,
                  215,
                  101,
                  161,
                  147,
                  217,
                  203,
                  225,
                  70,
                  206,
                  235,
                  121,
                  172,
                  28,
                  180,
                  133,
                  237,
                  95,
                  91,
                  55,
                  145,
                  58,
                  140,
                  245,
                  133,
                  126,
                  255,
                  0,
                  169
                ]
              },
              {
                "kind": "account",
                "path": "rewardMint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89
              ]
            }
          }
        },
        {
          "name": "tokenMetadataProgram",
          "address": "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
        },
        {
          "name": "sysvarInstructions",
          "address": "Sysvar1nstructions1111111111111111111111111"
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "associatedTokenProgram",
          "address": "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "retireTokensAndReward",
      "docs": [
        "§4.8. Burns the permitted SPL tokens, pays the reward and writes the receipt atomically."
      ],
      "discriminator": [
        80,
        215,
        119,
        130,
        106,
        70,
        135,
        168
      ],
      "accounts": [
        {
          "name": "owner",
          "writable": true,
          "signer": true,
          "relations": [
            "permit"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "bin",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin.asset",
                "account": "bin"
              }
            ]
          }
        },
        {
          "name": "campaign",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  97,
                  109,
                  112,
                  97,
                  105,
                  103,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin"
              }
            ]
          }
        },
        {
          "name": "permit",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  116,
                  111,
                  107,
                  101,
                  110,
                  45,
                  112,
                  101,
                  114,
                  109,
                  105,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "campaign"
              },
              {
                "kind": "account",
                "path": "mint"
              },
              {
                "kind": "account",
                "path": "owner"
              },
              {
                "kind": "account",
                "path": "permit.revision",
                "account": "tokenPermit"
              }
            ]
          }
        },
        {
          "name": "mint",
          "writable": true,
          "relations": [
            "permit"
          ]
        },
        {
          "name": "sourceToken",
          "docs": [
            "Any token account of this mint that the owner owns. Closed if the burn empties it."
          ],
          "writable": true
        },
        {
          "name": "receipt",
          "docs": [
            "One receipt per token permit."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  116,
                  111,
                  107,
                  101,
                  110,
                  45,
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "permit"
              }
            ]
          }
        },
        {
          "name": "rewardMint",
          "relations": [
            "campaign"
          ]
        },
        {
          "name": "reserve",
          "writable": true,
          "relations": [
            "campaign"
          ]
        },
        {
          "name": "ownerToken",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "account",
                "path": "owner"
              },
              {
                "kind": "const",
                "value": [
                  6,
                  221,
                  246,
                  225,
                  215,
                  101,
                  161,
                  147,
                  217,
                  203,
                  225,
                  70,
                  206,
                  235,
                  121,
                  172,
                  28,
                  180,
                  133,
                  237,
                  95,
                  91,
                  55,
                  145,
                  58,
                  140,
                  245,
                  133,
                  126,
                  255,
                  0,
                  169
                ]
              },
              {
                "kind": "account",
                "path": "rewardMint"
              }
            ],
            "program": {
              "kind": "const",
              "value": [
                140,
                151,
                37,
                143,
                78,
                36,
                137,
                241,
                187,
                61,
                16,
                41,
                20,
                142,
                13,
                131,
                11,
                90,
                19,
                153,
                218,
                255,
                16,
                132,
                4,
                142,
                123,
                216,
                219,
                233,
                248,
                89
              ]
            }
          }
        },
        {
          "name": "tokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "associatedTokenProgram",
          "address": "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "returnUnclaimedBin",
      "docs": [
        "§4.9. After the close, with no token outstanding, sends the Bin to its recovery recipient."
      ],
      "discriminator": [
        143,
        134,
        165,
        247,
        184,
        197,
        4,
        79
      ],
      "accounts": [
        {
          "name": "caller",
          "docs": [
            "Anyone. Pays any rent change the transfer causes."
          ],
          "writable": true,
          "signer": true
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "bin",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin.asset",
                "account": "bin"
              }
            ]
          }
        },
        {
          "name": "campaign",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  97,
                  109,
                  112,
                  97,
                  105,
                  103,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "bin"
              }
            ]
          }
        },
        {
          "name": "rewardMint",
          "relations": [
            "campaign"
          ]
        },
        {
          "name": "reserve",
          "docs": [
            "Read only: tokens in the reserve are not outstanding (§4.6)."
          ],
          "relations": [
            "campaign"
          ]
        },
        {
          "name": "binAsset",
          "writable": true
        },
        {
          "name": "recovery"
        },
        {
          "name": "mplCoreProgram",
          "address": "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        },
        {
          "name": "binCollection",
          "docs": [
            "bare asset."
          ],
          "optional": true
        }
      ],
      "args": []
    },
    {
      "name": "revokePermit",
      "docs": [
        "§4.3. Revokes an unused permit."
      ],
      "discriminator": [
        1,
        245,
        99,
        29,
        176,
        216,
        229,
        206
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "permit",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  114,
                  109,
                  105,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "permit.campaign",
                "account": "permit"
              },
              {
                "kind": "account",
                "path": "permit.source_asset",
                "account": "permit"
              },
              {
                "kind": "account",
                "path": "permit.revision",
                "account": "permit"
              }
            ]
          }
        }
      ],
      "args": []
    },
    {
      "name": "revokeTokenPermit",
      "docs": [
        "§4.8. Revokes an unused token permit."
      ],
      "discriminator": [
        227,
        1,
        6,
        209,
        41,
        12,
        113,
        37
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "permit",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  116,
                  111,
                  107,
                  101,
                  110,
                  45,
                  112,
                  101,
                  114,
                  109,
                  105,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "permit.campaign",
                "account": "tokenPermit"
              },
              {
                "kind": "account",
                "path": "permit.mint",
                "account": "tokenPermit"
              },
              {
                "kind": "account",
                "path": "permit.owner",
                "account": "tokenPermit"
              },
              {
                "kind": "account",
                "path": "permit.revision",
                "account": "tokenPermit"
              }
            ]
          }
        }
      ],
      "args": []
    },
    {
      "name": "setPause",
      "docs": [
        "§4.2. Stops permits and intake. Never stops redemption."
      ],
      "discriminator": [
        63,
        32,
        154,
        2,
        56,
        103,
        79,
        45
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  105,
                  110,
                  115,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "paused",
          "type": "bool"
        }
      ]
    }
  ],
  "accounts": [
    {
      "name": "bin",
      "discriminator": [
        254,
        7,
        131,
        225,
        223,
        87,
        157,
        218
      ]
    },
    {
      "name": "campaign",
      "discriminator": [
        50,
        40,
        49,
        11,
        157,
        220,
        229,
        192
      ]
    },
    {
      "name": "config",
      "discriminator": [
        155,
        12,
        170,
        224,
        30,
        250,
        204,
        130
      ]
    },
    {
      "name": "permit",
      "discriminator": [
        219,
        195,
        186,
        174,
        197,
        232,
        83,
        160
      ]
    },
    {
      "name": "redemptionReceipt",
      "discriminator": [
        220,
        43,
        221,
        166,
        174,
        69,
        111,
        26
      ]
    },
    {
      "name": "retirementReceipt",
      "discriminator": [
        47,
        148,
        156,
        19,
        231,
        230,
        200,
        230
      ]
    },
    {
      "name": "tokenPermit",
      "discriminator": [
        143,
        87,
        238,
        93,
        64,
        225,
        108,
        73
      ]
    }
  ],
  "events": [
    {
      "name": "assetRetired",
      "discriminator": [
        133,
        239,
        180,
        43,
        101,
        10,
        130,
        71
      ]
    },
    {
      "name": "binActivated",
      "discriminator": [
        2,
        35,
        250,
        248,
        80,
        175,
        169,
        212
      ]
    },
    {
      "name": "binRedeemed",
      "discriminator": [
        69,
        248,
        2,
        185,
        129,
        130,
        238,
        120
      ]
    },
    {
      "name": "binReturned",
      "discriminator": [
        47,
        24,
        226,
        44,
        216,
        146,
        58,
        157
      ]
    },
    {
      "name": "campaignClosed",
      "discriminator": [
        158,
        143,
        128,
        251,
        84,
        131,
        2,
        90
      ]
    },
    {
      "name": "configInitialized",
      "discriminator": [
        181,
        49,
        200,
        156,
        19,
        167,
        178,
        91
      ]
    },
    {
      "name": "intakePauseSet",
      "discriminator": [
        196,
        57,
        122,
        125,
        219,
        202,
        2,
        41
      ]
    },
    {
      "name": "permitCreated",
      "discriminator": [
        85,
        150,
        22,
        118,
        17,
        194,
        191,
        225
      ]
    },
    {
      "name": "permitRevoked",
      "discriminator": [
        177,
        216,
        44,
        90,
        156,
        213,
        20,
        186
      ]
    },
    {
      "name": "tokenPermitCreated",
      "discriminator": [
        156,
        83,
        112,
        61,
        129,
        107,
        59,
        234
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "notAdmin",
      "msg": "Signer is not the admin"
    },
    {
      "code": 6001,
      "name": "binAlreadyActivated",
      "msg": "This deployment already has a Bin"
    },
    {
      "code": 6002,
      "name": "zeroCost",
      "msg": "Bin cost must be above zero"
    },
    {
      "code": 6003,
      "name": "zeroReward",
      "msg": "Reward must be above zero"
    },
    {
      "code": 6004,
      "name": "notCoreAsset",
      "msg": "Account is not a Metaplex Core asset"
    },
    {
      "code": 6005,
      "name": "unsupportedAssetProfile",
      "msg": "Asset has plugins, external plugins or a collection"
    },
    {
      "code": 6006,
      "name": "wrongAssetOwner",
      "msg": "Asset is not owned by the expected wallet"
    },
    {
      "code": 6007,
      "name": "custodyNotVerified",
      "msg": "Asset owner after transfer is not the expected owner"
    },
    {
      "code": 6008,
      "name": "badRewardMint",
      "msg": "Reward mint must have 0 decimals, no authorities and supply equal to the cost"
    },
    {
      "code": 6009,
      "name": "reserveMismatch",
      "msg": "Reserve balance does not equal the cost"
    },
    {
      "code": 6010,
      "name": "intakePaused",
      "msg": "Intake is paused"
    },
    {
      "code": 6011,
      "name": "binNotActive",
      "msg": "Bin is not active"
    },
    {
      "code": 6012,
      "name": "campaignNotActive",
      "msg": "Campaign is not active"
    },
    {
      "code": 6013,
      "name": "wrongBin",
      "msg": "Account does not belong to this deployment's Bin"
    },
    {
      "code": 6014,
      "name": "permitUsed",
      "msg": "Permit was already used"
    },
    {
      "code": 6015,
      "name": "permitExpired",
      "msg": "Permit deadline has passed"
    },
    {
      "code": 6016,
      "name": "deadlineInPast",
      "msg": "Deadline must be in the future"
    },
    {
      "code": 6017,
      "name": "budgetExhausted",
      "msg": "Campaign budget cannot cover this reward"
    },
    {
      "code": 6018,
      "name": "cannotRetireBin",
      "msg": "The Bin cannot be retired into itself"
    },
    {
      "code": 6019,
      "name": "burnNotVerified",
      "msg": "Source asset is not in Core's burned state after the burn"
    },
    {
      "code": 6020,
      "name": "closeNotYetAllowed",
      "msg": "Only the admin may close before close_after"
    },
    {
      "code": 6021,
      "name": "redemptionNotOpen",
      "msg": "Redemption opens when the campaign is closed or fully paid"
    },
    {
      "code": 6022,
      "name": "insufficientTokens",
      "msg": "Token account holds less than the Bin's cost"
    },
    {
      "code": 6023,
      "name": "mathOverflow",
      "msg": "Arithmetic overflow"
    },
    {
      "code": 6024,
      "name": "notMetadataNft",
      "msg": "Not a Token Metadata NFT: needs its metadata and master edition, 0 decimals and supply 1"
    },
    {
      "code": 6025,
      "name": "rewardMintNotRetirable",
      "msg": "The reward token cannot be retired"
    },
    {
      "code": 6026,
      "name": "zeroAmount",
      "msg": "Amount must be above zero"
    },
    {
      "code": 6027,
      "name": "notEnoughToRetire",
      "msg": "Token account holds less than the permit's amount"
    },
    {
      "code": 6028,
      "name": "nftNotRetirableAsTokens",
      "msg": "This mint is a Token Metadata NFT: retire it as an NFT, not as tokens"
    },
    {
      "code": 6029,
      "name": "binUpdateAuthority",
      "msg": "The Bin's update authority must be the admin or none"
    },
    {
      "code": 6030,
      "name": "recipientNotAllowed",
      "msg": "The Bin cannot be delivered to this address"
    },
    {
      "code": 6031,
      "name": "closeAfterOutOfRange",
      "msg": "close_after must be in the future and at most a year away"
    },
    {
      "code": 6032,
      "name": "notUpgradeAuthority",
      "msg": "Signer is not the program's upgrade authority"
    },
    {
      "code": 6033,
      "name": "permitRevoked",
      "msg": "Permit was revoked"
    },
    {
      "code": 6034,
      "name": "nothingOutstanding",
      "msg": "No redemption tokens are outstanding"
    },
    {
      "code": 6035,
      "name": "adminIsUpgradeAuthority",
      "msg": "The admin must not be the program's upgrade authority"
    },
    {
      "code": 6036,
      "name": "burnAboveMaximum",
      "msg": "Redemption would burn more tokens than the redeemer allowed"
    },
    {
      "code": 6037,
      "name": "tokensOutstanding",
      "msg": "Redemption tokens are still outstanding"
    },
    {
      "code": 6038,
      "name": "collectionAccountMismatch",
      "msg": "Pass the Bin's collection account for an asset in a collection, and only then"
    },
    {
      "code": 6039,
      "name": "collectionNotSealed",
      "msg": "The Bin's collection must be sealed"
    },
    {
      "code": 6040,
      "name": "metadataNotLocked",
      "msg": "An asset in a collection must have its name and link locked (ImmutableMetadata)"
    },
    {
      "code": 6041,
      "name": "pluginNotAllowed",
      "msg": "The asset or its collection has a plugin the Bin profile refuses"
    }
  ],
  "types": [
    {
      "name": "assetRetired",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bin",
            "type": "pubkey"
          },
          {
            "name": "receipt",
            "type": "pubkey"
          },
          {
            "name": "sourceAsset",
            "type": "pubkey"
          },
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "method",
            "type": "u8"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "reward",
            "type": "u64"
          },
          {
            "name": "sequence",
            "type": "u64"
          },
          {
            "name": "historyHead",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "bin",
      "docs": [
        "`[\"bins-v1\",\"bin\", asset]`. The Bin PDA owns the Core asset: it is the vault (§2)."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "asset",
            "type": "pubkey"
          },
          {
            "name": "campaign",
            "type": "pubkey"
          },
          {
            "name": "recovery",
            "docs": [
              "Fixed at activation and disclosed in `BinActivated`: receives the Bin if every token is",
              "burned or returned to the reserve (§4.5, §4.9). Never an address of this deployment."
            ],
            "type": "pubkey"
          },
          {
            "name": "cost",
            "docs": [
              "C at activation; set once by `close_campaign` to the supply left after it burns the",
              "reserve (D1). The most a redemption can burn: it burns the tokens outstanding at the time,",
              "which only holder burns and transfers to the reserve make fewer (§4.6)."
            ],
            "type": "u64"
          },
          {
            "name": "termsHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "status",
            "type": {
              "defined": {
                "name": "binStatus"
              }
            }
          },
          {
            "name": "receiptCount",
            "type": "u64"
          },
          {
            "name": "historyHead",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "binActivated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bin",
            "type": "pubkey"
          },
          {
            "name": "asset",
            "type": "pubkey"
          },
          {
            "name": "campaign",
            "type": "pubkey"
          },
          {
            "name": "cost",
            "type": "u64"
          },
          {
            "name": "recovery",
            "docs": [
              "Where the Bin goes if nobody holds a token any more (§4.5, §4.9)."
            ],
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "binRedeemed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bin",
            "type": "pubkey"
          },
          {
            "name": "redeemer",
            "type": "pubkey"
          },
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "binReturned",
      "docs": [
        "The Bin left the vault for its recovery recipient because no token was outstanding: at the",
        "close (§4.5) or afterwards (§4.9)."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bin",
            "type": "pubkey"
          },
          {
            "name": "recovery",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "binStatus",
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "active"
          },
          {
            "name": "redeemed"
          },
          {
            "name": "returned"
          }
        ]
      }
    },
    {
      "name": "campaign",
      "docs": [
        "`[\"bins-v1\",\"campaign\", bin]`. One per Bin in v0 (§2). While active, B = U + P (§5)."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bin",
            "type": "pubkey"
          },
          {
            "name": "rewardMint",
            "type": "pubkey"
          },
          {
            "name": "reserve",
            "type": "pubkey"
          },
          {
            "name": "budget",
            "docs": [
              "B: the whole supply, C."
            ],
            "type": "u64"
          },
          {
            "name": "unallocated",
            "docs": [
              "U: still payable."
            ],
            "type": "u64"
          },
          {
            "name": "paid",
            "docs": [
              "P: paid to retirers."
            ],
            "type": "u64"
          },
          {
            "name": "burnedAtClose",
            "type": "u64"
          },
          {
            "name": "closeAfter",
            "docs": [
              "After this unix time anyone may close; the admin may close at any time."
            ],
            "type": "i64"
          },
          {
            "name": "status",
            "type": {
              "defined": {
                "name": "campaignStatus"
              }
            }
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "campaignClosed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bin",
            "type": "pubkey"
          },
          {
            "name": "paid",
            "type": "u64"
          },
          {
            "name": "burnedAtClose",
            "type": "u64"
          },
          {
            "name": "cost",
            "docs": [
              "The supply left after the close burn, or 0 when the Bin was returned because nobody holds",
              "a token. The most a redemption can burn: it burns only what is outstanding then (D2 Part 1)."
            ],
            "type": "u64"
          },
          {
            "name": "returnedToRecovery",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "campaignStatus",
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "active"
          },
          {
            "name": "closed"
          }
        ]
      }
    },
    {
      "name": "config",
      "docs": [
        "`[\"bins-v1\",\"config\"]`. One per deployment (§2)."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "rewardMint",
            "type": "pubkey"
          },
          {
            "name": "bin",
            "docs": [
              "The one Bin of this deployment; `Pubkey::default()` until activation."
            ],
            "type": "pubkey"
          },
          {
            "name": "intakePaused",
            "type": "bool"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "configInitialized",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "rewardMint",
            "type": "pubkey"
          },
          {
            "name": "upgradeAuthority",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "intakePauseSet",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "paused",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "permit",
      "docs": [
        "`[\"bins-v1\",\"permit\", campaign, source_asset, revision]`, `revision` as 4 little-endian bytes.",
        "Its terms never change: `used` and `revoked` are the only fields ever written after creation,",
        "and only one of them (§2, §4.3). A correction is a new revision; the old one is revoked."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "campaign",
            "type": "pubkey"
          },
          {
            "name": "sourceAsset",
            "type": "pubkey"
          },
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "reward",
            "type": "u64"
          },
          {
            "name": "deadline",
            "type": "i64"
          },
          {
            "name": "termsHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "used",
            "type": "bool"
          },
          {
            "name": "revision",
            "docs": [
              "0 for the permit `create_permit` issues; each `replace_permit` adds one."
            ],
            "type": "u32"
          },
          {
            "name": "revoked",
            "docs": [
              "Set by `revoke_permit` or `replace_permit`; a revoked permit never pays."
            ],
            "type": "bool"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "permitCreated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "permit",
            "type": "pubkey"
          },
          {
            "name": "sourceAsset",
            "type": "pubkey"
          },
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "reward",
            "type": "u64"
          },
          {
            "name": "deadline",
            "type": "i64"
          },
          {
            "name": "revision",
            "type": "u32"
          }
        ]
      }
    },
    {
      "name": "permitRevoked",
      "docs": [
        "A `Permit` or `TokenPermit` that can no longer pay; `replaced_by` is its next revision, if any."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "permit",
            "type": "pubkey"
          },
          {
            "name": "replacedBy",
            "type": {
              "option": "pubkey"
            }
          }
        ]
      }
    },
    {
      "name": "redemptionReceipt",
      "docs": [
        "`[\"bins-v1\",\"redemption\", bin]`. Exists only if the Bin was redeemed (§2)."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bin",
            "type": "pubkey"
          },
          {
            "name": "redeemer",
            "type": "pubkey"
          },
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "slot",
            "type": "u64"
          },
          {
            "name": "timestamp",
            "type": "i64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "retirementReceipt",
      "docs": [
        "One per intake; never edited (§2, §6). Its address is `[\"bins-v1\",\"receipt\", source]` for a",
        "Core asset or a Token Metadata NFT (source = asset or mint), and",
        "`[\"bins-v1\",\"token-receipt\", token_permit]` for SPL tokens, whose balances have no address."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "bin",
            "type": "pubkey"
          },
          {
            "name": "campaign",
            "type": "pubkey"
          },
          {
            "name": "permit",
            "docs": [
              "The `Permit` or `TokenPermit` that allowed this intake."
            ],
            "type": "pubkey"
          },
          {
            "name": "sourceAsset",
            "docs": [
              "The Core asset, or the mint of a Token Metadata NFT or of SPL tokens."
            ],
            "type": "pubkey"
          },
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "reward",
            "type": "u64"
          },
          {
            "name": "method",
            "docs": [
              "`METHOD_*` in lib.rs."
            ],
            "type": "u8"
          },
          {
            "name": "amount",
            "docs": [
              "Units destroyed: 1 for an NFT, the permit's raw amount for SPL tokens."
            ],
            "type": "u64"
          },
          {
            "name": "slot",
            "type": "u64"
          },
          {
            "name": "timestamp",
            "type": "i64"
          },
          {
            "name": "termsHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "sequence",
            "type": "u64"
          },
          {
            "name": "priorHead",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "tokenPermit",
      "docs": [
        "`[\"bins-v1\",\"token-permit\", campaign, mint, owner, revision]`. Allowlists one owner to retire",
        "exactly `amount` raw units of one SPL token mint at a fixed reward (§4.8). Revised like a",
        "`Permit`: terms never change, and a correction is a new revision with the same mint and owner."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "campaign",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "docs": [
              "Raw units (the mint's smallest unit) burned at intake, exactly."
            ],
            "type": "u64"
          },
          {
            "name": "reward",
            "type": "u64"
          },
          {
            "name": "deadline",
            "type": "i64"
          },
          {
            "name": "termsHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "used",
            "type": "bool"
          },
          {
            "name": "revision",
            "type": "u32"
          },
          {
            "name": "revoked",
            "type": "bool"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "tokenPermitCreated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "permit",
            "type": "pubkey"
          },
          {
            "name": "mint",
            "type": "pubkey"
          },
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "reward",
            "type": "u64"
          },
          {
            "name": "deadline",
            "type": "i64"
          },
          {
            "name": "revision",
            "type": "u32"
          }
        ]
      }
    }
  ]
};
